Title: Add SpottedMCP: MCP server for the AI DJ via the Spotify Web API (QL-867)

Brings the local SpottedMCP work onto GitHub (QL-867): an MCP server (streamable HTTP on `127.0.0.1:8328/mcp`) that lets the AI DJ control a Spotify account through the Web API and Spotify Connect. It's written against the Web API as it stands after Spotify's February 2026 changes. Node 22.18+, no build step.

## Commits

1. **Add SpottedMCP**: the server, the Spotify client, PKCE auth and the tests.
2. **Settle where the Spotify Client ID lives**: the server never stores the client secret and refuses to start if one is set. Adds `.env.example`. (This commit first put the ID in a host `shared/.env`; commit 4 replaces that.)
3. **Remove the PR request file** (housekeeping).
4. **Take the client ID from the environment; .env is optional**: see *Where the client ID comes from* below.

The first two were cherry-picked from the local checkout onto `origin/main` (`f7c640a Initial commit`), because the two histories were unrelated.

## Where the client ID comes from

The Spotify client ID isn't a secret under PKCE: it appears in every authorize URL. So on the host it comes from **Ground Control's registry** as a plain env var, `env: {SPOTTED_CLIENT_ID: "<client id>"}` on the `spottedmcp` service, which Ground Control writes into the generated launchd job. There is no `.env` and no `shared/` entry on the host.

- **Server:** runs cleanly with no `.env` at all. `main.ts` now loads a `.env` itself, and only if one exists. This replaces `node --env-file-if-exists=.env`, which on current Node prints `.env not found. Continuing without it.` on stderr. The scripts and the proposed service `cmd` are now plain `node src/main.ts`.
- **`.env` for manual runs** still works and is optional. A variable already in the environment wins over the file. The mode warning (file readable by group or others) fires only when there is a file.
- **Host login:** `cd ~/Services/spottedmcp/current && SPOTTED_CLIENT_ID=<client id> npm run auth`, as the service's user. The terminal login is otherwise unchanged.
- **Unchanged:** no client secret anywhere, and the startup refusal when `SPOTTED_CLIENT_SECRET` or `SPOTIFY_CLIENT_SECRET` is set (from the environment or a `.env`).
- README's Configuration, "Where the Client ID goes", Setup steps and Ground Control entries are rewritten to match. The proposed registry entry drops `shared: [".env"]` and `env_file: .env` and adds the `env:` line, with a placeholder only.

## Merge choices

- **README.md** was the only overlap. Kyle's initial commit had a single line, `# SpottedMCP`, and our README starts with that same line. I resolved the conflict by taking our README, which keeps his line as its first line. No other file from the initial commit existed, so nothing else was dropped or changed. There was no LICENSE or .gitignore to merge.

## Public-repo scan (and one fix)

I scanned every tracked file (and the diff of both commits) for tokens, client IDs or secrets, absolute personal paths, emails and account details.

- **Fixed:** the README's setup notes named a second redirect URI registered on the Spotify app's dashboard (an HTTPS callback on a personal domain). The code never uses it, and it describes private dashboard setup, so I reworded the line generically: remove any redirect URI nothing needs. I amended the commit that introduced it so the URI isn't anywhere in this branch's history.
- **Clean:** no token, client ID value (the docs use `<client id>`, the tests `fake-…`), client secret, `/Users/…` path or email is in the tree. `.env.example` has an empty `SPOTTED_CLIENT_ID=`. Test fixtures use fake IDs (`kyle_user`).
- **Ignored and untracked:** `.env`, `.env.*` (except `.env.example`), `token.json` and `*.tmp`. `git check-ignore` confirms `.env` and `token.json`.
- **Kept on purpose:** home-relative deploy paths (`~/Services/spottedmcp/…`, `~/.config/spottedmcp`, `~/Repos/ground-control/…`), the local ports (8328, 8888) and the proposed Ground Control entries. They describe how the service is deployed and contain no credentials. Commit author email matches the one on the initial commit.

## Tools (15)

`search`, `devices`, `now_playing`, `play`, `playback_control` (pause, resume, next, previous, seek, volume, shuffle, repeat), `transfer`, `queue_get`, `queue_add`, `playlist_list`, `playlist_create` (always uses the `DJ ` prefix and reuses an existing playlist with the same name), `playlist_items`, `playlist_add`, `playlist_remove_upcoming`, `playlist_reorder`, `recently_played`. Results are JSON; errors come back as `isError: true` with a structured `{error, message}`.

## Guards

- **Write guard:** a playlist is writable only if the authorised account owns it **and** its name starts with `SPOTTED_PREFIX` (default `"DJ "`). This is re-checked against a fresh `GET /playlists/{id}` on every write. An empty prefix is refused at startup.
- **Playing item:** `playlist_remove_upcoming` won't remove the playing item, or any URI that appears at or before it, from the playlist that is currently playing. If playback state can't be read, it refuses.
- **snapshot_id on every edit:** the edit is refused with `playlist_changed` unless the caller's snapshot matches the current one. Remove and reorder also pass the snapshot to Spotify.
- **No deletes or unfollows:** a fixed (method, path) allowlist. The only `DELETE` is `/playlists/{id}/items` on a writable playlist with a snapshot. A `PUT` that would replace a playlist's items is refused before it is sent.
- **429:** the server honours `Retry-After` up to 3 retries and fails fast with `rate_limited` past the cap (default 30 s). Writes aren't retried after a network error.
- **Tokens and secrets:** the refresh token is kept in `token.json` (0600 in a 0700 dir) and the access token in memory only. No token appears in logs or errors. A 401 triggers one refresh. The server refuses to start if `SPOTTED_CLIENT_SECRET` or `SPOTIFY_CLIENT_SECRET` is set. Host and redirect are bound to `127.0.0.1`, with a Host-header allowlist.

## Tests

`npm ci && npm test` on this branch, Node 26.9:

```
ℹ tests 49
ℹ suites 17
ℹ pass 49
ℹ fail 0
```

`npm run typecheck` is clean. The 10 new tests in `test/startup.test.ts` run the real entry point as a subprocess: with the ID only in the environment and no `.env` (server and `auth`, asserting an empty stderr and the ID in the authorize URL), with the ID only in a `.env`, with both (the environment wins), with a secret in either place (refused, value not printed), and with no ID at all (`auth` fails with `not_configured`).

`npm ci` reported 0 vulnerabilities. The tests run against a fake Spotify. **Nothing has been run against the real API yet**, because no app credentials exist yet. Actions is off on this repo, so there's no CI run.

## Open questions (from the README)

1. **Owner check vs `account_id`:** the write guard compares `owner.id` with `GET /me`'s `id`. Spotify now recommends `account_id`, and it's unclear whether `owner` carries one. If the first real run refuses Kyle's own `DJ ` playlists, check this first.
2. **Remove by position:** the API documents only URI removal, which drops every occurrence. So one copy of a duplicated track can't be removed.
3. **Reorder near the playing item:** there's no playing-item guard on reorder. Spotify Connect's behaviour when the playing track moves is untested.
4. **`snapshot_id` strictness:** if Spotify ever changes a snapshot without an edit, edits are refused until the caller re-reads.
5. Several player and queue reference pages weren't read individually. Their parameters are confirmed only by the changelog's endpoint list.
6. Tested on Node 26 only. `engines` says ≥ 22.18, but it hasn't been run on Node 22.

Not merged. Kyle merges, deploys and adds the Ground Control entries (including the client ID in `env:`).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_014iKvMDUo4HN9awxJg8BeQ7
https://claude.ai/code/session_014iKvMBBTxmyfGiSPvdzHrd
