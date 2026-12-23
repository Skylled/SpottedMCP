Title: Update hono to 4.13.27 for GHSA-fchq-xxfc-3c5m (QL-901)

Fixes the low-severity Hono advisory GHSA-fchq-xxfc-3c5m (CVE-2026-154431). Tracked in QL-901.

**This repo was not exposed.** The bug is in the AWS Lambda and Lambda@Edge adapters. Neither our code nor any installed dependency imports them, and the server runs on Node, not Lambda.

## Change

`package-lock.json` only: hono 4.13.24 to 4.13.27, within the existing ranges. hono comes in through `@modelcontextprotocol/sdk`, directly and through `@hono/node-server`. 4.13.28 was skipped because it had been public for less than 3 days.

## Checks

- `npm audit`: 1 low before, 0 after
- `npm run typecheck`: pass
- `npm test`: 49 passed, 0 failed, against a fake Spotify

Not run: the server or `auth` against a real Spotify account.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_014iKvMEfbTruTkQYxja9FFE
