const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

// Minimal .env loader (Node 18 has no built-in); real environment variables take precedence.
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const val = m[2].replace(/^(["'])(.*)\1$/, "$2");
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
} catch {}

function ghCliToken() {
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const TOKEN = process.env.GITHUB_TOKEN || ghCliToken();
const API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const PORT = Number(process.env.PORT) || 3000;
const POLL_MS = Math.max(Number(process.env.POLL_SECONDS) || 30, 10) * 1000;
const QUERY = process.env.PR_QUERY || "is:pr is:open review-requested:@me archived:false draft:false";
const MY_QUERY = process.env.MY_PR_QUERY || "is:pr is:open author:@me archived:false";
const GRAPHQL = process.env.GITHUB_GRAPHQL_URL || (/\/v3$/.test(API) ? API.replace(/\/v3$/, "/graphql") : `${API}/graphql`);

if (!TOKEN) {
  console.error("No GitHub token found. Set GITHUB_TOKEN in .env (see README) or run 'gh auth login'.");
  process.exit(1);
}

let state = { prs: [], mine: [], merged: [], error: null, updatedAt: null };
let lastPayload = "";
const clients = new Set();

async function ghGet(url) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pr-review-dashboard",
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Search results lack diff size, so fetch it per PR and reuse until the PR is updated.
const sizeCache = new Map();
async function diffSize(item) {
  const key = `${item.id}:${item.updated_at}`;
  if (!sizeCache.has(key)) {
    const pr = await ghGet(item.pull_request.url).catch(() => null);
    if (!pr) return { additions: null, deletions: null };
    sizeCache.set(key, { additions: pr.additions, deletions: pr.deletions });
  }
  return sizeCache.get(key);
}

async function fetchPRs() {
  const url = `${API}/search/issues?per_page=100&sort=updated&order=desc&q=${encodeURIComponent(QUERY)}`;
  const data = await ghGet(url);
  const sizes = await Promise.all(data.items.map(diffSize));
  const live = new Set(data.items.map((i) => `${i.id}:${i.updated_at}`));
  for (const k of sizeCache.keys()) if (!live.has(k)) sizeCache.delete(k);
  return data.items.map((i, n) => ({
    id: i.id,
    title: i.title,
    url: i.html_url,
    repo: i.repository_url.split("/repos/")[1],
    number: i.number,
    author: i.user && i.user.login,
    avatar: i.user && i.user.avatar_url,
    labels: i.labels.map((l) => ({ name: l.name, color: l.color })),
    comments: i.comments,
    createdAt: i.created_at,
    updatedAt: i.updated_at,
    additions: sizes[n].additions,
    deletions: sizes[n].deletions,
  }));
}

const MINE_GQL = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        id number title url isDraft createdAt updatedAt mergeStateStatus reviewDecision
        repository { nameWithOwner }
        author { login }
        commits(last: 1) { nodes { commit {
          statusCheckRollup { state }
          checkSuites(first: 100) { nodes { conclusion } }
        } } }
        reviewRequests(first: 30) { nodes { requestedReviewer {
          __typename
          ... on User { login avatarUrl }
          ... on Team { name }
          ... on Mannequin { login avatarUrl }
        } } }
        reviews(last: 100) { nodes { state submittedAt author { login avatarUrl } } }
      }
    }
  }
}`;

const CI = { SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", PENDING: "running", EXPECTED: "running" };

function reviewers(pr) {
  const byLogin = new Map();
  const sorted = [...pr.reviews.nodes].filter((r) => r.author).sort((a, b) => (a.submittedAt || "").localeCompare(b.submittedAt || ""));
  for (const r of sorted) {
    const login = r.author.login;
    if (login === pr.author?.login) continue; // authors replying to threads create COMMENTED reviews
    const prev = byLogin.get(login);
    let status = prev?.status;
    if (r.state === "APPROVED") status = "approved";
    else if (r.state === "CHANGES_REQUESTED") status = "changes";
    else if (r.state === "DISMISSED") status = "waiting";
    else if (r.state === "COMMENTED" && status !== "approved" && status !== "changes") status = "commented";
    if (status) byLogin.set(login, { name: login, avatar: r.author.avatarUrl, status });
  }
  // A pending request means the reviewer was (re-)asked, so they are waiting regardless of past reviews.
  for (const { requestedReviewer: rr } of pr.reviewRequests.nodes) {
    if (!rr) continue;
    const name = rr.login || rr.name;
    byLogin.set(name, { name, avatar: rr.avatarUrl || null, status: "waiting", team: rr.__typename === "Team" });
  }
  return [...byLogin.values()];
}

// Requires an actual approval: branches without protection report CLEAN even when nobody has reviewed.
function isReady(pr, ci, revs) {
  return (
    !pr.isDraft &&
    ci === "passed" &&
    revs.some((r) => r.status === "approved") &&
    !revs.some((r) => r.status === "changes") &&
    pr.reviewDecision !== "REVIEW_REQUIRED" &&
    pr.reviewDecision !== "CHANGES_REQUESTED" &&
    ["CLEAN", "HAS_HOOKS", "UNKNOWN"].includes(pr.mergeStateStatus)
  );
}

async function gql(query, variables) {
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "pr-review-dashboard" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  if (body.errors) throw new Error(`GitHub GraphQL: ${body.errors[0].message}`);
  return body.data;
}

const MERGED_DAYS = 30;
const MERGED_LIMIT = 30;
const MERGED_GQL = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes { ... on PullRequest { id number title url mergedAt repository { nameWithOwner } } }
  }
}`;

// Merges are rare, so reuse the result between polls.
let mergedCache = { at: 0, value: [] };
async function fetchMerged() {
  if (Date.now() - mergedCache.at < 60_000) return mergedCache.value;
  const since = new Date(Date.now() - MERGED_DAYS * 86400000).toISOString().slice(0, 10);
  const data = await gql(MERGED_GQL, { q: `is:pr is:merged author:@me archived:false merged:>=${since} sort:updated-desc` });
  const value = data.search.nodes
    .filter((n) => n && n.id)
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
    .slice(0, MERGED_LIMIT)
    .map((pr) => ({ id: pr.id, title: pr.title, url: pr.url, repo: pr.repository.nameWithOwner, number: pr.number, mergedAt: pr.mergedAt }));
  mergedCache = { at: Date.now(), value };
  return value;
}

async function fetchMine() {
  const data = await gql(MINE_GQL, { q: MY_QUERY });
  return data.search.nodes.filter((n) => n && n.id).map((pr) => {
    const revs = reviewers(pr);
    const commit = pr.commits.nodes[0]?.commit;
    let ci = CI[commit?.statusCheckRollup?.state] || null;
    // Workflows awaiting approval have no check runs, so the rollup alone reports SUCCESS (or nothing).
    if (ci !== "failed" && commit?.checkSuites.nodes.some((s) => s.conclusion === "ACTION_REQUIRED")) ci = "approval";
    return {
      id: pr.id,
      title: pr.title,
      url: pr.url,
      repo: pr.repository.nameWithOwner,
      number: pr.number,
      isDraft: pr.isDraft,
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
      ci,
      reviewers: revs,
      ready: isReady(pr, ci, revs),
    };
  });
}

function broadcast() {
  const payload = JSON.stringify(state);
  if (payload === lastPayload) return;
  lastPayload = payload;
  for (const res of clients) res.write(`data: ${payload}\n\n`);
}

async function poll() {
  const [prs, mine, merged] = await Promise.allSettled([fetchPRs(), fetchMine(), fetchMerged()]);
  const errors = [prs, mine, merged].filter((r) => r.status === "rejected").map((r) => r.reason.message);
  state = {
    prs: prs.status === "fulfilled" ? prs.value : state.prs,
    mine: mine.status === "fulfilled" ? mine.value : state.mine,
    merged: merged.status === "fulfilled" ? merged.value : state.merged,
    error: errors.join(" | ") || null,
    updatedAt: new Date().toISOString(),
  };
  // updatedAt changes every poll; compare on content only
  const { updatedAt, ...rest } = state;
  const key = JSON.stringify(rest);
  if (key !== poll.lastKey) {
    poll.lastKey = key;
    lastPayload = "";
    broadcast();
  }
}

const INDEX = path.join(__dirname, "public", "index.html");

const server = http.createServer((req, res) => {
  if (req.url === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
  } else if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(INDEX).pipe(res);
  } else {
    res.writeHead(404).end("Not found");
  }
});

setInterval(() => clients.forEach((r) => r.write(": ping\n\n")), 25000);

// Bind to loopback only; the page exposes private PR data.
server.listen(PORT, "127.0.0.1", () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Dashboard: ${url}`);
  if (process.argv.includes("--open")) {
    const [cmd, args] =
      process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin" ? ["open", [url]]
      : ["xdg-open", [url]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
  poll();
  setInterval(poll, POLL_MS);
});
