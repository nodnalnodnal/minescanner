# The MineScanner

A static, searchable index of Minecraft servers, built for [GitHub Pages](https://pages.github.com/). The site is pure HTML, CSS, and vanilla JavaScript — no build step. Open the repo root as a website and it just works.

The MineScanner is a non-profit project that scans thousands of Minecraft servers and publishes the results here. Visitors can search by IP, MOTD, or version, and filter by cracked (offline-mode), whitelist, software, version, and player count.

This repository currently ships **example data** (`"example": true` in `data/servers.json`) that uses RFC 5737 documentation IP addresses (`203.0.113.0/24` and `198.51.100.0/24`). The site shows a banner when example data is loaded. Replace the file with real scan results and set `"example": false` (or omit the flag) before publishing a live index. Never present example listings as real servers.

## Deploy on GitHub Pages

The site is meant to be served from the **repository root** (not a `docs/` folder or an Action-generated `dist/`/`out/` directory).

1. Push this repository to GitHub.
2. Open the repo **Settings** tab.
3. In the sidebar, choose **Pages**.
4. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
5. Set the branch to `main` (or `master`) and the folder to `/ (root)`.
6. Click **Save**.

GitHub will publish the site at `https://<owner>.github.io/<repo>/`. Custom domains can be added on the same Pages settings screen.

`.nojekyll` is included so GitHub Pages does not run Jekyll over the tree. That keeps files and folders whose names start with an underscore available, and avoids accidental processing of JSON or assets.

After the first deploy, Pages usually takes a minute or two. Later pushes to the chosen branch update the site automatically.

To preview locally before you deploy:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080/`. Because the app fetches `data/servers.json` at runtime, the files must be served over HTTP(S) — opening `index.html` as a `file://` URL will not load the data.

## Data file and JSON schema

The frontend loads **`data/servers.json`** with `fetch` when the page opens. Your scanner should overwrite this file with fresh results (same path, same schema). Missing or null fields are handled gracefully: the row still renders, and filters that need a definite yes/no (for example “cracked: yes”) skip servers where that field is absent.

### Top-level object

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `generated_at` | string (ISO 8601 timestamp) | Recommended | When this snapshot was produced. Shown as “Last updated” in the header. Include a timezone offset or `Z`. |
| `example` | boolean | No | Set to `true` only for fictional/demo data. The site shows an example-data banner when this is true. Omit or set `false` for real scans. |
| `servers` | array of server objects | Yes | The listings to display. Use `[]` if a scan produced no results. |

A raw array of servers (with no wrapper object) is also accepted, but the wrapper is preferred so `generated_at` and `example` can be published with the data.

### Server object

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `ip` | string | Recommended | IPv4, IPv6, or hostname. |
| `port` | number | No | Default Minecraft port is typically `25565`. Omitted ports are left off the displayed address. |
| `version` | string | No | Protocol/game version advertised by the server, e.g. `"1.21.4"` or `"1.20.1"`. |
| `motd` | string (or a simple chat component object with `text` / `extra`) | No | Message of the day. Legacy `§` (and `&`) color/format codes are rendered as colors; `§x§R§R§G§G§B§B` hex codes are supported. Codes are never interpreted as HTML — the page builds safe DOM nodes only. |
| `players_online` | number | No | Current player count. |
| `players_max` | number | No | Slot cap. |
| `players_sample` | array of strings | No | Up to 50 usernames the server itself advertised in its status response for this scan. |
| `cracked` | boolean | No | `true` if the server is offline-mode (often called “cracked”). `false` if online-mode. Omit if unknown. |
| `whitelisted` | boolean | No | `true` if a whitelist is enabled. Omit if unknown. |
| `software` | string | No | Server software, e.g. `Vanilla`, `Paper`, `Spigot`, `Purpur`, `Forge`, `Fabric`, `NeoForge`, `Quilt`, `Folia`, `Velocity`, `BungeeCord`. The alias `modded` is also read if `software` is missing. |
| `country` | string | No | ISO 3166-1 alpha-2 country code, e.g. `"US"`. |
| `last_seen` | string (ISO 8601 timestamp) | No | When this server last responded to a scan. |
| `favicon` | string | No | Optional server icon as a `data:image/png;base64,…` URL, or raw base64 PNG. Remote `http(s)` URLs are ignored. |

Unknown extra fields are ignored, so you can add scanner-specific metadata without breaking the site.

### Minimal example

```json
{
  "generated_at": "2026-11-29T20:15:00-05:00",
  "example": false,
  "servers": [
    {
      "ip": "203.0.113.10",
      "port": 25565,
      "version": "1.21.4",
      "motd": "§aWelcome to the server",
      "players_online": 12,
      "players_max": 100,
      "cracked": false,
      "whitelisted": false,
      "software": "Paper",
      "country": "US",
      "last_seen": "2026-11-29T20:10:00-05:00",
      "favicon": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA..."
    }
  ]
}
```

## How the scanner should update `data/servers.json`

The website never talks to the scan machine at request time. Whatever writes `data/servers.json` in this repo (or on the branch Pages deploys from) *is* the publishing step.

Typical approaches:

1. **Commit from the scanner host.** After a scan finishes, write the JSON file, then `git add data/servers.json && git commit && git push` to the Pages branch. GitHub Pages rebuilds on the push.
2. **GitHub Actions.** Have a workflow (scheduled or repository_dispatch) pull the latest snapshot from your scan server or an object store, write `data/servers.json`, and commit it back to the branch. This keeps scanner credentials off developer laptops.
3. **GitHub Contents API.** The scanner can `PUT` the file through the [repos contents API](https://docs.github.com/en/rest/repos/contents) (`PUT /repos/{owner}/{repo}/contents/data/servers.json`) with a token that can write the repo. Include the current file SHA when updating.

Keep the file under GitHub’s normal file-size limits (100 MB hard limit; try to stay well under a few MB so the browser can parse it quickly). The UI is written to stay usable with 10,000+ servers: search is debounced, filtering is done in memory, and results are paginated (50 per page).

When publishing real data:

- Overwrite the whole file (do not append).
- Set a fresh `generated_at`.
- Set `"example": false` or drop the field.
- Use real addresses, not RFC 5737 documentation ranges, unless a listing really is a test record.

## Running the included scanner

`scanner/scan.py` performs the scan described above: it gathers addresses from
a discovery source and/or a seed list, performs a Minecraft Server List Ping
against each one, works out the fields the site displays, and atomically
rewrites `data/servers.json`. It uses only the Python 3 standard library (3.8+),
so there is nothing to install.

A scheduled GitHub Actions workflow (`.github/workflows/scan.yml`) runs the same
scan every six hours on the default branch. It discovers servers from the public
catalogue, rescans the addresses already in `data/servers.json`, and commits the
result only when at least one server responded.

```bash
python3 scanner/scan.py --seeds scanner/seeds.txt
```

Options:

| Flag | Default | Purpose |
| --- | --- | --- |
| `--seeds PATH` | `scanner/seeds.txt` | Seed file to read; repeatable. |
| `--seed HOST[:PORT]` | – | Scan one address from the command line; repeatable. |
| `--rescan PATH` | – | Also scan every address in an existing snapshot (e.g. `data/servers.json`). |
| `--output PATH` | `data/servers.json` | Snapshot to write. |
| `--timeout SECONDS` | `5` | Connect/read timeout per attempt. |
| `--concurrency N` | `32` | Parallel scans, capped at 256. |
| `--protocol N` | `767` | Protocol number sent in the status handshake. |
| `--limit N` | no limit | Scan only the first N addresses (useful for testing). |
| `--discover SOURCE` | off | Find addresses from a public source (`minecraft-java-servers`); repeatable. |
| `--discover-limit N` | `500` | Maximum addresses to take from discovery. |
| `--discover-timeout SECONDS` | `20` | Timeout for discovery requests. |
| `--allow-empty` | off | Write the snapshot even when no server responded. |
| `--history DIR` | off | Also write a dated snapshot copy to `DIR` (default `data/history/`) to keep a scan history. |
| `--history-keep N` | 30 | Maximum number of history snapshots to keep. |
| `--audit HOST[:PORT]` | – | Audit a server you own and print weak settings; repeatable. |
| `--confirm-ownership` | off | Confirm ownership non-interactively (required outside a terminal). |
| `--min-protocol N` | `765` | Audit warns when a server is older than this protocol level. |
| `--no-mode-detection` | off | Skip the login probe, leaving cracked/online-mode unknown. |
| `--probe-name NAME` | `MineScanProbe` | Username sent by the login probe. |
| `--verbose` | off | List every failed address and probe error. |
| `--quiet` | off | Only print the final summary. |

The scanner writes the file atomically and replaces the previous snapshot, as
recommended above. It never edits `example`, so publishing a real scan removes
the example-data banner automatically. If no server responds, it refuses to
write at all and leaves the existing snapshot in place, so a network outage or a
bad seed list cannot blank the live index; pass `--allow-empty` when you
deliberately want to publish an empty `servers` array. The exit status is `0`
when at least one server responded, `1` when none did, and `2` for a usage
problem — handy for CI.

### Seed list format

`scanner/seeds.txt` holds one address per line: `host`, `host:port`, or
`[ipv6]:port`. Blank lines and `#` comments are ignored. Add the servers you
want to scan there, or pass `--seed`/`--rescan` instead. Only scan servers you
are allowed to probe. SRV records are not followed: if a server only exists as
an SRV target, list the target host and port explicitly.

### Discovery

`--discover minecraft-java-servers` pulls server addresses from the public
catalogue at [minecraft-java-servers.com](https://minecraft-java-servers.com/api)
(no key required; its anonymous limit is 25 requests per hour, and a full pull
is only a few pages of up to 500 entries). Only addresses — and occasionally a
country or software hint — come from the catalogue. Every server is still
pinged here, so MOTD, players, version, software and cracked/online-mode always
reflect the live server; a hint is used only when the ping cannot determine the
value.

Discovered addresses are merged with your seed list and with `--rescan`, so the
index accumulates and keeps servers that a later catalogue page drops.
`--discover-limit` caps how many come from discovery, and `--limit` caps the
total scanned per run. Favicons dominate the snapshot size, so a few thousand
listings can reach several megabytes.

```bash
python3 scanner/scan.py --discover minecraft-java-servers --rescan data/servers.json
```

### Auditing your own servers

`--audit` is a separate mode for servers you operate. It reports the settings
that most often get a server abused — offline/cracked mode, no whitelist, and an
outdated protocol — and never writes `data/servers.json`:

```bash
python3 scanner/scan.py --audit play.example.com --confirm-ownership
```

Audit targets must be named explicitly: the mode refuses to run with
`--discover`, `--rescan`, `--seed` or `--seeds`, so it cannot be pointed at
servers found elsewhere. It also requires an ownership confirmation — pass
`--confirm-ownership`, or answer the prompt when running in a terminal.

Checks:

- **offline-mode** — the login probe completed without Mojang authentication,
  so anyone can connect under any username.
- **no-whitelist** — the probe reached the server without a whitelist check.
  Whitelist detection is a heuristic: a whitelist refusal is reported as
  enabled, and online-mode servers cannot be tested before authentication.
- **old-version** — the advertised protocol is below `--min-protocol`
  (default `765`, Minecraft 1.20.4).

Exit status is `0` when nothing was flagged, `1` when there are warnings or an
unreachable target, and `2` for usage or confirmation problems.

### Tests

`scanner/test_scan.py` starts throwaway mock Minecraft servers on loopback and
exercises the packet handling: status framing, compressed login frames,
online/offline detection, kicks, chat-component flattening, target parsing, and
the empty-scan guard. It needs nothing beyond the standard library.

```bash
python3 -m unittest discover -s scanner
```

### What the scanner detects

- **Version, MOTD, player counts, favicon** come straight from the status
  response. Chat components (objects with `text`/`extra`) are flattened to
  legacy `§` color codes, which the page renders safely.
- **Cracked (offline-mode)** is determined with a login probe: an Encryption
  Request means online-mode (`cracked: false`), a Login Success means
  offline-mode (`cracked: true`). A kick (whitelist, ban, full server) leaves
  the field out rather than guessing. Disable with `--no-mode-detection`.
- **Software** is best-effort. It is read from `modinfo`/`forgeData` and from
  the software name servers put in `version.name` (Paper, Purpur, Fabric,
  NeoForge, Velocity, and so on). When nothing identifies it, the field is
  omitted.
- **Whitelisted** and **country** are *not* detectable from the protocol and are
  therefore omitted. Extend `scan_target()` if you have another data source for
  them (for example a GeoIP lookup keyed on `ip`).

## Using the site

The site is four static pages sharing one stylesheet and one script:

- **Home** (`index.html`) — snapshot stats, a random spotlight of servers with players online, the most-played list, and a jump-off into search.
- **Search** (`search.html`) — the full filter set. Search matches IP, port, MOTD (color codes stripped), version, software and country. Filters cover offline/online mode, whitelist, software, version, country, “has players online,” and min/max online players. Sort by players online, player capacity, last seen or IP, in either direction. Press `/` to focus the box.
- **Server pages** (`server.html?address=host:port`) — every listing has a page with its favicon, MOTD, full status, copy button, and other servers running the same software.
- **Players** (`players.html`, `player.html?player=name`) — browse names sampled from server status responses, see which servers a player was seen on, and whether they are online right now.
- **Categories** (`categories.html`) — servers grouped by MOTD category (Skyblock, Prison, PvP, Bed Wars, Survival, Modded, Factions, Anarchy, Offline-mode/cracked, Uncategorized), filterable from search.
- **Rankings** (`rankings.html`) — most players online, biggest player caps, and most recently seen, each linking to the server pages.
- **History** (`history.html`) — dated scan snapshots the scanner wrote with `--history data/history`, showing servers and players online per run.
- **Ping** (`ping.html`) — how the Server List Ping protocol works and a copy-paste scanner command to ping one server.
Server pages can also show the player names a server advertised in its own public status response for that scan.

**Copy IP** copies `ip:port` to the clipboard. Search state lives in the **URL query string**, so a view can be bookmarked or shared. Parameters: `q`, `cracked`, `whitelisted`, `software`, `version`, `category`, `country`, `online`, `min_players`, `max_players`, `sort` (`players`, `capacity`, `last_seen`, `ip`), `order`, `page`.

## Project layout

```
index.html           # Home: stats, spotlights, player spotlight, features
search.html          # Filterable server search
server.html          # Per-server detail page (?address=host:port)
players.html         # Browse players sampled from server status responses
player.html          # Servers a player was seen on (?player=name)
categories.html      # Servers grouped by MOTD category
ping.html            # Server List Ping reference + ping command builder
history.html         # Scanner run history (data/history/)
rankings.html        # Leaderboards
assets/style.css     # Theme
assets/app.js        # Shared data loading, MOTD rendering, page controllers
data/servers.json    # Scan snapshot (written by scanner/scan.py)
data/history/        # Dated scan snapshots (written with --history)
scanner/scan.py      # Server List Ping scanner
scanner/discover.py  # Address discovery from public catalogues
scanner/test_scan.py # Protocol tests against mock servers
scanner/test_discover.py # Discovery tests against a fake catalogue
scanner/seeds.txt    # Extra addresses to scan
.nojekyll            # Disable Jekyll on GitHub Pages
README.md            # This file
```
