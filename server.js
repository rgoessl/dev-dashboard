const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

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

if (!TOKEN) {
  console.error("Set GITHUB_TOKEN or run 'gh auth login' (needs 'repo' scope for private repos).");
  process.exit(1);
}

let state = { prs: [], error: null, updatedAt: null };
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

function broadcast() {
  const payload = JSON.stringify(state);
  if (payload === lastPayload) return;
  lastPayload = payload;
  for (const res of clients) res.write(`data: ${payload}\n\n`);
}

async function poll() {
  try {
    state = { prs: await fetchPRs(), error: null, updatedAt: new Date().toISOString() };
  } catch (e) {
    state = { ...state, error: e.message };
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
  console.log(`Dashboard: http://localhost:${PORT}`);
  poll();
  setInterval(poll, POLL_MS);
});
