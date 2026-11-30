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

## Using the site

- **Search** matches IP, port, MOTD (color codes stripped), version, software, and country. Press `/` to focus the box.
- **Filters** cover cracked, whitelisted, software, version, “has players online,” and a minimum player count.
- **Sort** by players online, last seen, or IP, in ascending or descending order.
- **Copy IP** copies `ip:port` to the clipboard.
- The current search, filters, sort, and page are stored in the **URL query string**, so a view can be bookmarked or shared. Parameters: `q`, `cracked`, `whitelisted`, `software`, `version`, `online`, `min_players`, `sort`, `order`, `page`.

## Project layout

```
index.html           # Page shell
assets/style.css     # Theme
assets/app.js        # Search, filters, pagination, MOTD rendering
data/servers.json    # Scan snapshot (replaced by your backend)
.nojekyll            # Disable Jekyll on GitHub Pages
README.md            # This file
```
