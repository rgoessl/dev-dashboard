const http = require("http");
const fs = require("fs");
const os = require("os");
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
const POLL_MS = Math.max(Number(process.env.POLL_SECONDS) || 60, 10) * 1000;
const QUERY = process.env.PR_QUERY || "is:pr is:open review-requested:@me archived:false draft:false";
const MY_QUERY = process.env.MY_PR_QUERY || "is:pr is:open author:@me archived:false";
const GRAPHQL = process.env.GITHUB_GRAPHQL_URL || (/\/v3$/.test(API) ? API.replace(/\/v3$/, "/graphql") : `${API}/graphql`);
const TRANSLATION_BOT = (process.env.TRANSLATION_BOT || "translation-import-export[bot]").toLowerCase();
const REVIEW_PROMPT = path.join(__dirname, "prompts", "translation-review.md");
const MAX_DIFF_CHARS = 400_000;
const REVIEW_TIMEOUT_MS = 10 * 60_000;
// Empty value omits the flag. Values go into a shell command on Windows, so restrict the characters.
const TRANSLATION_REVIEW_MODEL = process.env.TRANSLATION_REVIEW_MODEL ?? "auto";
const TRANSLATION_REVIEW_EFFORT = process.env.TRANSLATION_REVIEW_EFFORT ?? "";
for (const v of [TRANSLATION_REVIEW_MODEL, TRANSLATION_REVIEW_EFFORT]) {
  if (!/^[\w.-]*$/.test(v)) {
    console.error(`Invalid translation review setting: ${v}`);
    process.exit(1);
  }
}

if (!TOKEN) {
  console.error("No GitHub token found. Set GITHUB_TOKEN in .env (see README) or run 'gh auth login'.");
  process.exit(1);
}

let state = { prs: [], mine: [], merged: [], error: null, updatedAt: null };
let lastPayload = "";
const clients = new Set();
// Review drafts by PR id, in memory only: { status: running|done|error|publishing|published, text?, error?, url? }
const drafts = new Map();
let copilot = { status: "checking", reason: null };
// ok | readonly | unknown (fine-grained tokens expose no scopes, so write access can't be verified)
let githubWrite = { status: "unknown", reason: null };

const GH_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "pr-review-dashboard",
};

class RateLimitError extends Error {}
let pausedUntil = 0;
let backoffMs = 60_000;

function pauseError() {
  return new RateLimitError(`GitHub rate limit reached; requests paused until ${new Date(pausedUntil).toLocaleTimeString()}`);
}

function assertNotPaused() {
  if (Date.now() < pausedUntil) throw pauseError();
}

// Per GitHub's guidance: wait retry-after, else until x-ratelimit-reset, else back off exponentially from one minute.
function pauseFor(waitMs) {
  assertNotPaused();
  pausedUntil = Date.now() + Math.max(waitMs, 1000) + 1000;
  throw pauseError();
}

function checkRateLimit(res, body, what) {
  if (res.status !== 403 && res.status !== 429) return;
  const retryAfter = Number(res.headers.get("retry-after"));
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  const exhausted = res.headers.get("x-ratelimit-remaining") === "0";
  if (!retryAfter && !exhausted && !/rate limit/i.test(body)) return;
  if (Date.now() >= pausedUntil) {
    console.warn(`Rate limited on ${what}: HTTP ${res.status}, retry-after=${retryAfter || "-"}, remaining=${res.headers.get("x-ratelimit-remaining")}, request id ${res.headers.get("x-github-request-id")}. ${body.slice(0, 160)}`);
  }
  if (retryAfter) pauseFor(retryAfter * 1000);
  if (exhausted && reset) pauseFor(reset * 1000 - Date.now());
  const wait = backoffMs;
  if (Date.now() >= pausedUntil) backoffMs = Math.min(backoffMs * 2, 5 * 60_000);
  pauseFor(wait);
}

async function ghGet(url, { accept, text = false } = {}) {
  assertNotPaused();
  const res = await fetch(url, { headers: accept ? { ...GH_HEADERS, Accept: accept } : GH_HEADERS });
  if (!res.ok) {
    const body = await res.text();
    checkRateLimit(res, body, url.replace(API, ""));
    throw new Error(`GitHub API ${res.status}: ${body.slice(0, 200)}`);
  }
  return text ? res.text() : res.json();
}

const REVIEW_GQL = `query($q: String!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        databaseId number title url createdAt updatedAt additions deletions
        repository { nameWithOwner }
        author { __typename login avatarUrl }
        labels(first: 20) { nodes { name color } }
        comments { totalCount }
        reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } } } }
      }
    }
  }
}`;

// GraphQL also returns diff size and requested reviewers, so one request replaces REST search plus a GET per PR.
async function fetchPRs() {
  const data = await gql(REVIEW_GQL, { q: `${QUERY} sort:updated-desc` });
  const me = data.viewer.login.toLowerCase();
  return data.search.nodes.filter((n) => n && n.databaseId).map((pr) => {
    // GraphQL omits the "[bot]" suffix that REST logins have.
    const login = pr.author ? (pr.author.__typename === "Bot" ? `${pr.author.login}[bot]` : pr.author.login) : null;
    const direct = pr.reviewRequests.nodes.some((r) => r.requestedReviewer?.login?.toLowerCase() === me);
    return {
      id: pr.databaseId,
      title: pr.title,
      url: pr.url,
      repo: pr.repository.nameWithOwner,
      number: pr.number,
      author: login,
      translation: !!login && login.toLowerCase() === TRANSLATION_BOT,
      avatar: pr.author && pr.author.avatarUrl,
      labels: pr.labels.nodes.map((l) => ({ name: l.name, color: l.color })),
      comments: pr.comments.totalCount,
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
      additions: pr.additions,
      deletions: pr.deletions,
      // Listed for review only because one of my teams was requested.
      viaTeam: !direct,
    };
  });
}

const MINE_GQL = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        id number title url isDraft createdAt updatedAt mergeable reviewDecision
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
// mergeStateStatus is not used: GraphQL reports BLOCKED for approved, green PRs that REST calls "clean".
function isReady(pr, ci, revs) {
  return (
    !pr.isDraft &&
    ci === "passed" &&
    revs.some((r) => r.status === "approved") &&
    !revs.some((r) => r.status === "changes") &&
    pr.reviewDecision !== "REVIEW_REQUIRED" &&
    pr.reviewDecision !== "CHANGES_REQUESTED" &&
    pr.mergeable !== "CONFLICTING"
  );
}

async function gql(query, variables) {
  assertNotPaused();
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "pr-review-dashboard" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    const text = await res.text();
    checkRateLimit(res, text, "GraphQL");
    throw new Error(`GitHub GraphQL ${res.status}: ${text.slice(0, 200)}`);
  }
  const body = await res.json();
  if (body.errors) {
    // The primary GraphQL limit is reported as a 200 with a RATE_LIMITED error.
    if (body.errors.some((e) => e.type === "RATE_LIMITED")) {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      pauseFor(reset ? reset * 1000 - Date.now() : backoffMs);
    }
    throw new Error(`GitHub GraphQL: ${body.errors[0].message}`);
  }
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

function payload() {
  return JSON.stringify({ ...state, drafts: Object.fromEntries(drafts), copilot, githubWrite });
}

function broadcast() {
  const data = payload();
  if (data === lastPayload) return;
  lastPayload = data;
  for (const res of clients) res.write(`data: ${data}\n\n`);
}

// One at a time: bursts of simultaneous search requests trip GitHub's secondary limit.
const settle = (fn) => fn().then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason }));

async function poll() {
  const prs = await settle(fetchPRs);
  const mine = await settle(fetchMine);
  const merged = await settle(fetchMerged);
  const errors = [prs, mine, merged].filter((r) => r.status === "rejected").map((r) => r.reason.message);
  if (!errors.length) backoffMs = 60_000;
  state = {
    prs: prs.status === "fulfilled" ? prs.value : state.prs,
    mine: mine.status === "fulfilled" ? mine.value : state.mine,
    merged: merged.status === "fulfilled" ? merged.value : state.merged,
    error: [...new Set(errors)].join(" | ") || null,
    updatedAt: new Date().toISOString(),
  };
  if (prs.status === "fulfilled") {
    const live = new Set(state.prs.map((p) => p.id));
    for (const [id, d] of drafts) if (!live.has(id) && d.status !== "running") drafts.delete(id);
  }
  // updatedAt changes every poll; compare on content only
  const { updatedAt, ...rest } = state;
  const key = JSON.stringify(rest);
  if (key !== poll.lastKey) {
    poll.lastKey = key;
    lastPayload = "";
    broadcast();
  }
}

function killTree(child) {
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGKILL");
}

// JSON output separates the final answer from intermediate narration like "I'm reading the files first".
function finalAnswer(out) {
  let last = "";
  let final = "";
  for (const line of out.split("\n")) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== "assistant.message" || !ev.data.content) continue;
    last = ev.data.content;
    if (ev.data.phase === "final_answer") final = ev.data.content;
  }
  return (final || last).trim();
}

// The agent gets no allow rules, so non-interactive mode denies every tool except reading the working directory.
function runCopilot(cwd, prompt = "Read prompt.md and follow its instructions to review review.diff.", timeoutMs = REVIEW_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const win = process.platform === "win32";
    const args = ["-p", win ? `"${prompt}"` : prompt, "--output-format=json", "--no-custom-instructions", "--no-ask-user", "--disable-builtin-mcps", "--deny-tool=shell", "--deny-tool=write"];
    if (TRANSLATION_REVIEW_MODEL) args.push(`--model=${TRANSLATION_REVIEW_MODEL}`);
    // The CLI rejects a reasoning effort together with the auto model.
    if (TRANSLATION_REVIEW_EFFORT && TRANSLATION_REVIEW_MODEL !== "auto") args.push(`--reasoning-effort=${TRANSLATION_REVIEW_EFFORT}`);
    const env = { ...process.env };
    // The dashboard token may lack Copilot access; let the CLI use its own login.
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    const opts = { cwd, env, stdio: ["ignore", "pipe", "pipe"] };
    // npm's Windows shim is a .cmd file, which needs a shell; all args here are constants.
    const child = win ? spawn(`copilot ${args.join(" ")}`, { ...opts, shell: true }) : spawn("copilot", args, opts);
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error("Review timed out"));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e.code === "ENOENT" ? new Error("Copilot CLI not found. Install @github/copilot and run 'copilot login'.") : e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = finalAnswer(out);
      if (code === 0 && text) resolve(text);
      else reject(new Error(err.trim().slice(-300) || `Copilot CLI exited with code ${code}`));
    });
  });
}

async function checkGithubWrite() {
  try {
    const res = await fetch(`${API}/user`, { headers: GH_HEADERS });
    const header = res.headers.get("x-oauth-scopes");
    if (!res.ok || header === null) return;
    const scopes = header.split(",").map((s) => s.trim());
    if (scopes.includes("repo") || scopes.includes("public_repo")) githubWrite = { status: "ok", reason: null };
    else githubWrite = { status: "readonly", reason: `Token scopes: ${header || "none"}. Publishing needs the 'repo' scope.` };
  } catch {}
  broadcast();
}

// There is no offline login check for the CLI, so send a trivial prompt (uses a small amount of Copilot quota).
async function checkCopilot() {
  try {
    await runCopilot(os.tmpdir(), "Reply with the single word OK.", 60_000);
    copilot = { status: "ok", reason: null };
  } catch (e) {
    copilot = { status: "error", reason: e.message };
    console.warn(`Copilot not connected: ${e.message}`);
  }
  broadcast();
}

async function runReview(pr) {
  const set = (d) => {
    drafts.set(pr.id, d);
    broadcast();
  };
  set({ status: "running" });
  let dir;
  try {
    let diff = await ghGet(`${API}/repos/${pr.repo}/pulls/${pr.number}`, { accept: "application/vnd.github.diff", text: true });
    if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated: too large to include in full]\n`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-review-"));
    fs.copyFileSync(REVIEW_PROMPT, path.join(dir, "prompt.md"));
    fs.writeFileSync(path.join(dir, "review.diff"), diff);
    set({ status: "done", text: await runCopilot(dir) });
  } catch (e) {
    set({ status: "error", error: e.message });
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  }
}

async function publishReview(pr, body, event) {
  const res = await fetch(`${API}/repos/${pr.repo}/pulls/${pr.number}/reviews`, {
    method: "POST",
    headers: { ...GH_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ body, event }),
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).html_url;
}

function readJson(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// Host check blocks DNS rebinding; the JSON content type forces a CORS preflight for cross-site pages.
function isLocalRequest(req) {
  const host = req.headers.host;
  const ok = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const originOk = !req.headers.origin || req.headers.origin === `http://${host}`;
  return ok && originOk && /^application\/json\b/.test(req.headers["content-type"] || "");
}

async function handleReviewApi(req, res, action) {
  const send = (code, obj) => res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(obj));
  if (!isLocalRequest(req)) return send(403, { error: "Forbidden" });
  let body;
  try {
    body = await readJson(req);
  } catch {
    return send(400, { error: "Invalid request" });
  }
  const pr = state.prs.find((p) => p.id === body.id && p.translation);
  if (!pr) return send(404, { error: "Not a translation PR in the current list" });
  const draft = drafts.get(pr.id);
  const busy = draft && (draft.status === "running" || draft.status === "publishing");

  if (action === "start") {
    if (copilot.status !== "ok") return send(409, { error: "Copilot not connected" });
    if (busy) return send(409, { error: "Already in progress" });
    runReview(pr);
    return send(202, {});
  }
  if (action === "discard") {
    if (busy) return send(409, { error: "Already in progress" });
    drafts.delete(pr.id);
    broadcast();
    return send(200, {});
  }
  // publish
  if (githubWrite.status === "readonly") return send(403, { error: "GitHub token has no write access" });
  if (!draft || draft.status !== "done") return send(409, { error: "No draft to publish" });
  if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 65000) return send(400, { error: "Invalid review text" });
  const event = body.event || "COMMENT";
  if (!["COMMENT", "APPROVE", "REQUEST_CHANGES"].includes(event)) return send(400, { error: "Invalid review type" });
  drafts.set(pr.id, { status: "publishing", text: body.text });
  broadcast();
  try {
    const url = await publishReview(pr, body.text, event);
    drafts.set(pr.id, { status: "published", url });
    broadcast();
    send(200, {});
  } catch (e) {
    drafts.set(pr.id, draft);
    broadcast();
    send(502, { error: e.message });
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
    res.write(`data: ${payload()}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
  } else if (req.method === "POST" && /^\/api\/review\/(start|publish|discard)$/.test(req.url)) {
    handleReviewApi(req, res, req.url.split("/").pop());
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
  checkCopilot();
  checkGithubWrite();
});
