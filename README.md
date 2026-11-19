# PR Review Dashboard

A local dashboard showing PRs awaiting your review and your own open PRs, refreshed automatically.

## Requirements

- Node.js 18 or later
- A GitHub account (or GitHub Enterprise) with access to the repos you want to see

## Setup

Authenticate using **one** of the options below, then run `npm start`. The server starts and opens the dashboard in your browser at http://localhost:3000.

### Option 1: GitHub CLI

1. Install the [GitHub CLI](https://cli.github.com/).
2. Run `gh auth login` and follow the prompts. The token is kept in your OS credential store.
3. Run `npm start`.

### Option 2: `.env` file

1. Create a token at https://github.com/settings/personal-access-tokens/new (fine-grained) with read access to the repositories you want to monitor: Pull requests (read), Metadata (read). A classic token with the `repo` scope also works. Set an expiry.
2. Copy `.env.example` to `.env` and set your token:
   ```
   GITHUB_TOKEN=your_token_here
   ```
3. Run `npm start`.

`.env` is git-ignored. It holds the token in plain text, so keep it out of shared folders and backups, and never commit it.

If `GITHUB_TOKEN` is set (in `.env` or your shell), it is used instead of the GitHub CLI. Variables already set in your shell take precedence over `.env`.

## Configuration

Set these in `.env` or as environment variables. All are optional.

| Variable | Default | Description |
| --- | --- | --- |
| `GITHUB_TOKEN` | GitHub CLI token | GitHub access token |
| `GITHUB_API_URL` | `https://api.github.com` | API URL, for GitHub Enterprise |
| `GITHUB_GRAPHQL_URL` | derived from API URL | GraphQL URL override |
| `PORT` | `3000` | Local port (bound to 127.0.0.1 only) |
| `POLL_SECONDS` | `30` | Refresh interval (minimum 10) |
| `PR_QUERY` | `is:pr is:open review-requested:@me archived:false draft:false` | Search for PRs awaiting your review |
| `MY_PR_QUERY` | `is:pr is:open author:@me archived:false` | Search for your own PRs |

To start the server without opening the browser, run `node server.js`.
