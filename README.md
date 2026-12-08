# SpottedMCP

An MCP server that lets an agent (Ace's AI DJ) control **Kyle's Spotify** through the Spotify Web API
and Spotify Connect: search, see and steer playback on any Connect device, manage the queue, and
build "DJ " playlists (QL-867). It is the Spotify sibling of `~/Repos/mcplaylist` (Apple Music) and
follows its layout, transport and guard style.

Written against the Web API as it stands after Spotify's **February 2026** changes (Development Mode,
Premium-only, `/tracks` → `/items`, `POST /users/{id}/playlists` removed). See
[Spotify API notes and open questions](#spotify-api-notes-and-open-questions).

## Tools

All results are JSON text. Errors come back as `isError: true` with
`{"error": "<code>", "message": ..., ...detail}`. Items are identified by Spotify URI
(`spotify:track:…`). Playlist positions are **0-based**, as in Spotify's API. `playlist` arguments take
an ID, a `spotify:playlist:…` URI or an `open.spotify.com` link.

| Tool | What it does |
|---|---|
| `search` | Catalog search: `query`, `types` (track, album, artist, playlist, show, episode, audiobook; default track), `limit` ≤ **10** (Spotify's cap since Feb 2026), `offset`, `market`. |
| `devices` | Spotify Connect devices: id, name, type, active, volume. |
| `now_playing` | Track or episode, `progress_ms`, `context_uri`, device, shuffle, repeat. `active: false` when nothing plays. |
| `play` | Play a `context_uri` (playlist, album, artist, show), optionally at `offset_position` or `offset_uri`, **or** a list of track `uris`. Optional `position_ms`, `device_id`. |
| `playback_control` | `action`: pause, resume, next, previous, seek (`position_ms`), volume (`volume_percent`), shuffle (`shuffle`), repeat (`repeat`: track, context or off). Optional `device_id`. |
| `transfer` | Move playback to `device_id`; `play` to start there. |
| `queue_get` | Currently playing plus the upcoming queue. |
| `queue_add` | Add a track or episode to the end of the queue. |
| `playlist_list` | Kyle's playlists, each with `snapshot_id` and `writable`. |
| `playlist_create` | Creates a private (unless `public: true`) playlist. **The name always gets the `DJ ` prefix.** If Kyle already owns a playlist with that name, it is returned with `created: false`. |
| `playlist_items` | A page of items with positions, plus the playlist's `snapshot_id` and `writable`. |
| `playlist_add` | Adds URIs (≤ 100) at the end or at `position`. Needs `snapshot_id`. |
| `playlist_remove_upcoming` | Removes URIs (≤ 100). Needs `snapshot_id`. Spotify removes **every occurrence** of a URI. |
| `playlist_reorder` | Moves `range_length` items from `range_start` to before `insert_before`. Needs `snapshot_id`. |
| `recently_played` | Recent plays (≤ 50) with `played_at` and context, `before`/`after` cursors. |

Every edit returns the new `snapshot_id`; pass it to the next edit.

### Guards

- **Write guard.** A playlist is writable only if the authorised account owns it (`owner.id` equals
  `GET /me`'s `id`) **and** its name starts with `SPOTTED_PREFIX` (default `"DJ "`, case-sensitive,
  space included). This is checked against a fresh `GET /playlists/{id}` on every write, so a renamed
  or re-owned playlist stops being writable at once. `playlist_create` adds the prefix when it is
  missing. An empty prefix is refused at startup. There is no allowlist of other names.
- **Playing item.** When the playlist being edited is the current playback context,
  `playlist_remove_upcoming` refuses the playing item. Spotify removes by URI and drops every
  occurrence, so it also refuses any URI that appears at or before the playing item's last
  position. In both cases nothing is removed (`protected`). If the playback state can't be read
  (a 429, say), the removal is refused instead of done blind. When nothing plays, or something else
  is the context, the guard doesn't apply.
- **snapshot_id on every edit.** Each edit tool requires the caller's `snapshot_id`. The server refuses
  the edit (`playlist_changed`, with `current_snapshot_id`) unless it matches the playlist's current
  snapshot. Remove and reorder also send it to Spotify, which checks it again. Spotify's add endpoint
  takes no snapshot, so for adds the server's own check is the guard.
- **No deletes or unfollows.** `src/spotify.ts` calls Spotify only through a fixed (method, path)
  allowlist. Nothing in it can unfollow ("delete") a playlist or touch `/me/library`, followers,
  `/users/…` or any other delete. The one `DELETE` it allows is `/playlists/{id}/items`, and only with
  a `snapshot_id` and only on a writable playlist. `PUT /playlists/{id}/items` is allowed for reorder
  only: a body with `uris` (a replace, which can empty a playlist) is refused before it is sent.
- **429.** A 429 is retried after `Retry-After` seconds (1 s if the header is missing), up to 3 times.
  A `Retry-After` longer than `SPOTTED_MAX_RETRY_AFTER_S` (default 30) is not slept through: the tool
  fails with `rate_limited` and `retry_after_s`. Retrying a write after a 429 is safe, because Spotify
  didn't run it. A network error or timeout on a write is **not** retried, and its message says the
  write may or may not have happened.
- **Tokens.** The refresh token is stored in `SPOTTED_TOKEN_DIR/token.json`, written atomically with
  mode 0600 in a 0700 dir. A loosened file is re-tightened when it is read. The access token lives
  in memory only. No log line or error message contains a token: token errors carry only Spotify's
  `error` code. A 401 refreshes the token once.

## Run

Node 22.18+ (uses Node's built-in TypeScript type stripping, so there is no build step).

```bash
npm ci
npm run auth         # one time, on the host: see Setup
npm start            # node src/main.ts → http://127.0.0.1:8328/mcp
npm test             # tests run against an in-process fake Spotify; the real API is never called
npm run typecheck
```

- MCP endpoint: `POST http://127.0.0.1:8328/mcp` (streamable HTTP, stateless, JSON responses).
- `GET /health` → `200 {"ok":true}`. It only checks that the process is up and never calls Spotify,
  so an outage or a missing token can't make it flap.
- Binds `127.0.0.1` only. Requests to `/mcp` whose `Host` header is not in the allowlist get a 403.

### Configuration (environment variables)

Every setting is an environment variable. On the host, the launchd job's environment supplies
them (Ground Control's registry `env:`). For a manual run you can also put them in a `.env` in the
working directory: the server loads it if it exists, and a variable already in the environment wins.
With no `.env` the server says nothing about it.

| Var | Default | |
|---|---|---|
| `SPOTTED_CLIENT_ID` | *(required)* | The Spotify app's client ID. On the host: the registry's `env:` for the service. There is no secret setting (see Setup). |
| `SPOTTED_TOKEN_DIR` | `~/.config/spottedmcp` | Holds `token.json` (0600). Kept outside the release dir, so deploys don't lose it. |
| `SPOTTED_PORT` | `8328` | |
| `SPOTTED_PREFIX` | `DJ ` | Writable-name prefix. Must not be empty. |
| `SPOTTED_REDIRECT_URI` | `http://127.0.0.1:8888/callback` | Must be `http://127.0.0.1:…` (Spotify rejects `localhost`). `auth` listens there. |
| `SPOTTED_ALLOWED_HOSTS` | *(empty)* | Extra accepted `Host` values (e.g. a tailnet name). |
| `SPOTTED_MAX_RETRY_AFTER_S` | `30` | Longest 429 wait a tool call will sit through. |
| `SPOTTED_REQUEST_TIMEOUT_MS` | `15000` | Per request to Spotify. |
| `SPOTTED_API_BASE`, `SPOTTED_ACCOUNTS_BASE` | Spotify's | Only for tests. |

## Setup (Kyle, once)

### Where the Client ID goes (and the secret doesn't)

- **Client secret: do not store it at all.** SpottedMCP uses Authorization Code with PKCE, which
  proves the login with a one-time code verifier instead of a secret. The code has no setting for a
  secret and never sends one. Don't put it in `.env`, the Ground Control registry, a password note or
  this repo. If it was saved or shown anywhere, use **Rotate client secret** in the Spotify dashboard;
  that doesn't affect PKCE. As a backstop, the server refuses to start while `SPOTTED_CLIENT_SECRET`
  or `SPOTIFY_CLIENT_SECRET` is set, without printing the value.
- **Client ID:** env var **`SPOTTED_CLIENT_ID`**. It identifies the app and isn't a secret: under
  PKCE it appears in every authorize URL the browser opens. It is still kept out of this repo.
  - **On the host: Ground Control's registry.** The service entry's `env:` block sets
    `SPOTTED_CLIENT_ID`, and Ground Control writes it into the generated launchd job like any other
    non-secret variable (see [Ground Control](#ground-control) below). There is no `.env` on the
    host and no `shared/` entry for one. The server starts cleanly without it.
  - **`npm run auth` on the host** doesn't run under launchd, so give it the ID on the command line
    (step 3 below): `SPOTTED_CLIENT_ID=<client id> npm run auth`.
  - **Manual runs: `.env` is optional.** In a checkout you can put `SPOTTED_CLIENT_ID=…` in a `.env`
    in the working directory instead (`.env.example` shows the format). The server loads it if it
    exists. A variable already set in the environment wins over the file. If the file is readable
    by anyone but its owner, the server warns at startup; with no file it says nothing. Make it `600`.
  - **Git.** `.gitignore` ignores `.env`, `.env.*` (except `.env.example`), `token.json` and `*.tmp`.
- **Refresh token:** written by `npm run auth` to `~/.config/spottedmcp/token.json` (`600`, dir
  `700`), outside both the repo and the releases. Set `SPOTTED_TOKEN_DIR` to move it.
- **Redirect URIs.** This server only uses `http://127.0.0.1:8888/callback`. Config refuses any
  other host. If the dashboard lists any other redirect URI that nothing else needs, remove it so
  the app accepts one redirect only.

### Steps

1. In the Spotify dashboard (done): a Web API app on the **Premium** account the DJ will control,
   with redirect URI `http://127.0.0.1:8888/callback`. Under User Management, that account must be on
   the allowlist (5 users max in Development Mode).
2. Put the client ID in Ground Control's registry: the `spottedmcp` service entry's
   `env: {SPOTTED_CLIENT_ID: "<client id>"}` (see [Ground Control](#ground-control)). Nothing else on
   the host holds it: no `.env`, no `shared/` directory.
3. Stage the app. Then, as the service's user, run the login from the release with the ID prefixed
   on the command line (the terminal login itself is unchanged):

   ```bash
   cd ~/Services/spottedmcp/current
   SPOTTED_CLIENT_ID=<client id> npm run auth
   ```

   Open the URL it prints in a browser on the Mac and approve. The browser lands on
   `127.0.0.1:8888/callback`, and the command saves `token.json` and prints the scopes it was
   granted. The command waits up to 5 minutes. It only accepts a callback carrying its own `state`.
   Port 8888 has to be free while it runs. The prefix sets the variable for that one command only.
4. Start the service (`groundctl start spottedmcp`). Refresh tokens last **6 months from that
   approval**, and refreshing doesn't extend them. After 6 months, tools fail with `reauth_required`:
   run step 3's `npm run auth` again.

Scopes requested (the minimum for these tools): `user-read-playback-state`,
`user-modify-playback-state`, `user-read-currently-playing`, `playlist-read-private`,
`playlist-modify-private`, `playlist-modify-public`, `user-read-recently-played`. Spotify has no
`playlist-read-public` scope: public playlists need none.

## Ground Control

This repo follows `~/Repos/ground-control/INTEGRATION.md`: it ships no plist or install script, logs
to stdout/stderr only, runs in the foreground, binds loopback, and takes its config from the
environment (a `.env` is optional, for manual runs). It has not
been added to the registry yet. Proposed entries for `~/Repos/ground-control/services.yaml`:

```yaml
# under apps:
  spottedmcp:
    repo: Skylled/SpottedMCP
    build: [["npm", "ci", "--omit=dev"]]
    check: ["test", "-f", "src/main.ts"]

# under services:
  spottedmcp:
    tier: critical
    dir: ~/Services/spottedmcp/current
    cmd: ["node", "src/main.ts"]
    port: 8328
    health: /health
    # The Spotify app's client ID: not a secret under PKCE (it's in every
    # authorize URL). Never add the client secret here or anywhere else.
    env: {SPOTTED_CLIENT_ID: "<client id>"}
    repo: Skylled/SpottedMCP
    description: "Spotify Web API / Connect MCP for the AI DJ (127.0.0.1:8328/mcp)"
```

The token lives in `~/.config/spottedmcp/token.json` (or `SPOTTED_TOKEN_DIR`), not in the release dir.
Run `npm run auth` as the user the service runs as, from any checkout, with the ID in its
environment: `SPOTTED_CLIENT_ID=<client id> npm run auth` (or a `.env` in that checkout).

## Spotify API notes and open questions

Read on 2026-12-08 from developer.spotify.com: the February 2026 migration guide, the
February/March/May/July 2026 changelogs, and reference pages. The changelog index ends at July 2026,
and nothing later was found. **Nothing here has been run against the real API**, because no app
credentials exist yet.

Endpoints used: `GET /me`, `GET /search`, `GET|PUT /me/player`, `GET /me/player/devices`,
`PUT /me/player/play|pause|seek|volume|shuffle|repeat`, `POST /me/player/next|previous`,
`GET|POST /me/player/queue`, `GET /me/player/recently-played`, `GET|POST /me/playlists`,
`GET /playlists/{id}`, `GET|POST|PUT|DELETE /playlists/{id}/items`. Every one is in the changelog's
"still available" list. Things that changed and that this code follows:

- Search `limit` is now 0–10 (default 5).
- Playlist creation is `POST /me/playlists`. `POST /users/{id}/playlists` is gone.
- `/playlists/{id}/tracks` became `/items`. Each entry's `track` became `item`, and the remove body's
  `tracks` became `items`. The code reads `item` and falls back to `track`.
- `GET /me` lost `country`, `email`, `product` and `followers`, and gained `account_id`. Premium
  can't be checked up front: a non-Premium account shows up as `premium_required` on player calls.
- Development Mode allows 5 allowlisted users, and the app owner must have Premium.
- **Changing in the 2026 docs:** quota is counted per developer account, and an exceeded quota is a
  429 with `reason: QUOTA_EXCEEDED`. A quota 429 may carry no useful `Retry-After`. If it carries
  none, the client waits 1 s, retries 3 times, then reports `rate_limited`.

Open questions:

1. **Owner check vs `account_id`.** The write guard compares `playlist.owner.id` with `GET /me`'s `id`.
   The docs added `account_id` and say to prefer it for account linking. They don't say whether
   `owner` carries an `account_id` too, or whether `owner.id` and `me.id` might stop matching. If the
   guard refuses Kyle's own `DJ ` playlists on the first real run, check this first.
2. **Remove by position.** The current remove reference documents only `{uri}` items (no `positions`),
   so removal drops every occurrence of a URI. The guard allows for that, but you can't remove one copy
   of a duplicated track.
3. **Reorder near the playing item.** Reordering a playlist that is playing has no playing-item guard.
   How Spotify Connect handles moving the playing track, or items before it, is untested.
4. **`snapshot_id` strictness.** Equality is strict. If Spotify ever changes a snapshot for reasons
   other than an edit, edits will be refused (`playlist_changed`) until the caller re-reads.
5. Reference pages for pause, seek, volume, shuffle, repeat, transfer, queue and recently-played weren't
   read individually. Their parameters (`position_ms`, `volume_percent`, `state`, `device_ids`/`play`,
   `uri`, `limit`/`before`/`after`) are the long-standing ones, confirmed only by the changelog's
   endpoint list. Some reference pages still lag the changelog: they show `tracks` and `popularity` as
   "deprecated" rather than removed.
6. Tested on Node 26 only. `engines` says ≥ 22.18, the first 22.x with type stripping on by default.
   It hasn't been run on Node 22.

Prior art (MIT): github.com/coconutbird/spotify-mcp and github.com/gupta-kush/spotify-mcp. Neither is a
dependency and no code was taken from either. This version was written from Spotify's docs and
mcplaylist's design; neither repo was consulted.
