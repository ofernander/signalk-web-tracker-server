# signalk-web-tracker-server

Receives position reports from the [signalk-web-tracker](https://github.com/ofernander/signalk-web-tracker)
plugin.

## Requirements
- Public facing server with terminal access and basic web hosting knowledge
- Docker and Docker Compose

Or, without a server of your own: a shared web host whose control panel can run
Node.js apps — see [Shared hosting (cPanel)](#shared-hosting-cpanel).

## Install
The image is published to GitHub Container Registry for `amd64` and `arm64`,
so you only need two files:
```bash
mkdir signalk-web-tracker-server && cd signalk-web-tracker-server
curl -fsSLO https://raw.githubusercontent.com/ofernander/signalk-web-tracker-server/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/ofernander/signalk-web-tracker-server/main/.env.example -o .env
```

Set `SHARED_KEY` to a long random string:
```bash
openssl rand -hex 32
```
This key later gets used in the SignalK plugin.

Set `VESSEL_NAME` to whatever should title the map.

Then:
```bash
mkdir -p data
docker compose up -d
```

`mkdir -p data` first, or Docker creates it root-owned. The container publishes
to host port 8080.

### Updating
```bash
docker compose pull
docker compose up -d
```

`latest` follows the `main` branch. To stay on a release, change the image tag
in `docker-compose.yml` to a version such as `:0.4.0` (or `:0.4` for its
patch updates).

### Build from source
```bash
git clone https://github.com/ofernander/signalk-web-tracker-server.git
cd signalk-web-tracker-server
cp .env.example .env
```
In `docker-compose.yml`, replace the `image:` line with `build: .`, then
`docker compose up -d --build`.

## Shared hosting (cPanel)
Docker is the recommended install. If you only have a shared web host, it can
still run here provided its cPanel has **Setup Node.js App** (CloudLinux's
Node.js Selector — check your plan, not every one includes it) and offers
**Node.js 22.13 or newer**. Older versions won't start: the built-in SQLite
needs 22.13. There is no build step and the only dependency is Express.

Not yet tested on a real shared host — reports welcome.

1. Create a subdomain (e.g. `tracker.example.com`) in cPanel. Install at the
   root of a domain or subdomain rather than a sub-folder like
   `example.com/tracker`.
2. Upload this repo to a folder in your home directory (e.g. `~/tracker`) with
   File Manager, FTP, or cPanel's Git Version Control. Keep it outside
   `public_html`.
3. In **Setup Node.js App**, create an application:
   - Node.js version: 22.13 or newer
   - Application mode: Production
   - Application root: the folder from step 2
   - Application URL: the subdomain from step 1
   - Application startup file: `src/server.js`
4. Add environment variables in the same screen: at least `SHARED_KEY` and
   `VESSEL_NAME`. Everything in the [Configuration](#configuration) table works
   here; skip `PORT`, the host assigns it.
5. Click **Run NPM Install**, then **Start App** (or **Restart**).
6. Open `https://tracker.example.com/healthz` — it should return
   `{ "ok": true, ... }`.

Track data and log photos are written to `data/` inside the application root,
so that folder must be writable by your account (it is by default). Back it up
like any other site files.

After changing environment variables or uploading new code, restart the app
from the same screen.

## Configuration
All via `.env`. See `.env.example` for the full list.

| Variable | Default | Notes |
|---|---|---|
| `SHARED_KEY` | — | Required. Server exits if unset. |
| `VESSEL_NAME` | `SignalK-Web-Tracker` | Map heading, page `<title>`, and link-preview title. |
| `SITE_DESCRIPTION` | `Live position tracking for <VESSEL_NAME>.` | Meta/Open Graph description — the sentence shown under the title in search results and link previews. |
| `DEPTH_UNIT` | `ft` | Chart depths: `ft`, `m`, or `fm` (fathoms). |
| `PORT` | `8080` | Inside the container. |
| `TIMESTAMP_WINDOW_SEC` | `300` | Replay window for ingest. |
| `INGEST_RATE_MAX` | `60` | Per client IP, per window. |
| `INGEST_RATE_WINDOW_SEC` | `60` | |
| `DB_PATH` | `data/web-tracker-server.db` | 
| `GUEST_PASSWORD_ENABLED` | `false` | Put the track behind a password. See [Privacy and logins](#privacy-and-logins). |
| `GUEST_PASSWORD` | — | Required when `GUEST_PASSWORD_ENABLED=true`. |
| `EDITOR_PASSWORD` | — | Editor login. Empty = off. At least 12 characters. |
| `TELEMETRY` | `true` | Anonymous usage statistics; `false` turns them off. See [Usage statistics / Telemetry](#usage-statistics--telemetry). |

## Privacy and logins
By default the map is public. Two optional passwords change that:

- **Guest password** (`GUEST_PASSWORD_ENABLED=true` + `GUEST_PASSWORD`): the
  page asks for the password before showing anything. The track, logs, and
  photos are refused without it, and the page title and link previews say
  "Vessel tracker" instead of the vessel name. Share the password with the
  people who should see the boat. A login lasts 30 days.
- **Editor password** (`EDITOR_PASSWORD`): a lock icon appears next to the
  GitHub link (top-right on phones and tablets); log in there as the editor.
  When the guest password is on, the editor password also works in the guest
  popup. A login lasts 7 days.

### Direct edits

Logged in as the editor, you edit the track and logs from the map:

- **Logs:** the **+** chip, or a click on empty map, starts a new log at that
  spot with the boat's latest readings. A log's reader has **Edit** and
  **Delete**. While the form is open, a click on a track point moves the log
  there and back-dates it to that fix; a click anywhere else (a hike ashore)
  moves it and keeps the time. Untick *Include boat readings* to leave them
  off. Photos are resized in the browser before upload.
- **Points:** a point's popup has **Delete point** and **Add points after**
  (click the map to draw positions into the gap, then Done). With the date
  range narrowed, **Delete N points in range** clears that span; logs stay.

Edits write to the same storage as the boat, and the last write wins: if the
boat re-publishes a log you edited, its version replaces yours.

Logging in sets a signed, HttpOnly cookie — no password is stored in the
browser. To log everyone out, change the password and restart: existing
logins for that password stop working. Five wrong passwords from one address
lock it out for 15 minutes.

Use HTTPS (your reverse proxy or host provides it), or the password crosses the
network in the clear. `/healthz` stays public; it only reports a point count.

## API

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/ingest` | HMAC | Boat pushes a batch of points |
| `POST /api/ingest/log` | HMAC | noon-log pushes a log entry with photos |
| `GET /api/track` | guest password, if on | Whole track as JSON, for the map |
| `GET /photos/<file>` | guest password, if on | Log photos |
| `GET /api/session` | none | Who this browser is logged in as |
| `POST /api/login` | none | `{ password }` → session cookie |
| `POST /api/logout` | none | Clears the session cookie |
| `GET /healthz` | none | Liveness |

### `POST /api/ingest`
Authenticated. Accepts a batch of points from the boat.

Headers:
- `X-Timestamp` — Unix seconds
- `X-Signature` — `HMAC-SHA256(SHARED_KEY, "{timestamp}.{rawBody}")`, hex

The signature covers the exact request bytes, so the server captures the raw
body before parsing. Requests outside `TIMESTAMP_WINDOW_SEC`, with a bad
signature, or missing either header get a 401.

Request body:
```json
{
  "points": [
    {
      "id": 412,
      "ts": "2026-07-17T15:11:04.000Z",
      "lat": 37.7793,
      "lon": -122.2527,
      "env": [
        { "label": "Heading", "value": 215, "unit": "°" },
        { "label": "Wind Speed", "value": 4.4, "unit": "kt" }
      ]
    }
  ]
}
```

Per point: `ts` accepts an ISO-8601 string or epoch seconds and is normalized to
epoch seconds on the way in. `lat`/`lon` must be numbers in range. `id` is the
boat-side row id, used only to compute `accepted`; it defaults to 0 if absent.
`env` is optional and free-form — the server stores whatever labels the boat
sends, which is why a sensor added mid-voyage needs no server change.

Example:
```bash
BODY='{"points":[{"id":1,"ts":"2026-07-17T15:11:04.000Z","lat":37.7793,"lon":-122.2527,"env":[]}]}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SHARED_KEY" -hex | awk '{print $2}')

curl -X POST http://localhost:8080/api/ingest \
  -H "Content-Type: application/json" \
  -H "X-Timestamp: $TS" \
  -H "X-Signature: $SIG" \
  -d "$BODY"
```

Returns `{ accepted, stored }`. `accepted` is the highest boat-side id in the
batch and advances the plugin's watermark; `stored` is how many were new.

Points are deduplicated on `(timestamp, latitude, longitude)`, not on the boat's
id — a replayed batch returns 200 with `stored: 0` while `accepted` still
advances. That is the lost-ACK recovery path, and the durability design depends
on it.

A malformed point rejects the whole batch. This is deliberate — the alternative
silently drops data — but it means a bad buffered point stalls the watermark
until it is dealt with.

An empty `points` array is accepted and returns `{ accepted: 0, stored: 0 }`.

Responses:

| Code | Body | When |
|---|---|---|
| 200 | `{ accepted, stored }` | Batch stored, or replayed |
| 400 | `{ "error": "invalid JSON" }` | Body isn't parseable JSON |
| 400 | `{ "error": "expected { points: [...] }" }` | No `points` array |
| 400 | `{ "error": "invalid point in batch" }` | Any point fails validation |
| 401 | `{ "error": "unauthorized" }` | Bad/missing signature or timestamp |
| 429 | `{ "error": "rate limited" }` | Over `INGEST_RATE_MAX` for this IP |
| 500 | `{ "error": "storage error" }` | Write failed |

The 401 body never says which check failed — the reason is logged server-side
only, so a caller can't probe for it.

### `GET /api/track`
Public, no auth. Returns `{ vessel, count, points }`, oldest first.

```bash
curl http://localhost:8080/api/track
```

```json
{
  "vessel": "VESSEL NAME",
  "count": 2,
  "points": [
    {
      "ts": 1752764604,
      "lat": 37.7791,
      "lon": -122.2521,
      "env": [{ "label": "Heading", "value": 212, "unit": "°" }]
    },
    {
      "ts": 1752768204,
      "lat": 37.7793,
      "lon": -122.2527,
      "env": [{ "label": "Heading", "value": 215, "unit": "°" }]
    }
  ]
}
```

`ts` is epoch seconds here, not the ISO string the boat sent. No pagination and
no filtering — the whole track comes back every call. The map's date range
filters client-side from this payload.

Returns 500 `{ "error": "read error" }` if the read fails.

### `GET /healthz`
Liveness.

```bash
curl http://localhost:8080/healthz
```

```json
{ "ok": true, "points": 1284 }
```

`points` is the total row count, ignoring any date filtering.

## Map
The map uses the [Open Waters Seamap](https://openwaters.io/charts/seamap/)
style — base map, bathymetry and seamarks in one hosted style, no API key. If
the style can't be fetched, the track still draws on a plain water background.

Seamap tiles and style are CC BY 4.0 (© Open Waters: Seamap), built on
OpenStreetMap data (© OpenStreetMap contributors, ODbL) with VersaTiles,
Mapterhorn and Seascape. The full credits are in the map's ⓘ attribution
control.

Not for navigation: seamarks are crowd-sourced and depths are not reduced to a
chart datum.

## Data
SQLite at `data/web-tracker-server.db`

To clear all track data:
```bash
docker compose down
rm data/web-tracker-server.db
docker compose up -d
```

## Usage statistics / Telemetry
Out of mostly pure curiosity this app collects and sends anonymous usage statistics which includes the following.

What is sent:
- A random ID generated on first run (not derived from your device, account or anything about you)
- The app version, and whether it runs in Docker or directly on Node.js
- Node.js major version, operating system and CPU architecture
- App specific settings:
  - whether the guest password and the editor login are turned on (never the passwords themselves)
  - the chart depth unit (feet, metres or fathoms)
  - the rough size of the track and the log book, as a range such as "1k-10k" points (never the positions or the entries)
- Your IP address, stored with each ping for up to 30 days solely to detect and block abuse, then erased. It is never shown in any statistics.

What is **not** sent: names, location data/position, vessel name, MMSI, track, log entries or photos, your shared key or passwords, or ANY other personal data.

Data collected is never given to a 3rd party in any form.

>**To turn telemetry off: set `TELEMETRY=false` in `.env` (on shared hosting, in the app's environment variables) and restart the app.**