# ECO Media Digital Twin

A deterministic, file-backed digital twin for broadcast channels and media operations. The twin reconciles channel capacity against overlapping schedules, tracks production asset lifecycle, and surfaces the state and impact of channel incidents in a repeatable snapshot.

## Run and validate

Requires Node.js 22 or later. No runtime dependencies are required.

```sh
npm ci
npm run lint
npm test
npm run build
npm start
```

The API listens on `127.0.0.1:4174` by default. Set `PORT` to change the port and `ECO_DATA_DIR` to choose a data directory; otherwise the twin persists to `.data/media-digital-twin.json`.

## Operations

- `GET /health`, `GET /twin` (sorted, deterministic full snapshot)
- `GET /channels`, `POST /channels`
- `GET /assets`, `POST /assets`, `POST /assets/{id}/transition`
- `GET /schedules`, `POST /schedules`, `POST /schedules/{id}/transition`
- `GET /incidents`, `POST /incidents`, `POST /incidents/{id}/resolve`

Create a channel and assets, then move each asset through `ingested -> editing -> approved` before scheduling:

```json
{"id":"channel-1","name":"World News","capacityMbps":100}
```

```json
{"id":"schedule-1","channelId":"channel-1","assetIds":["asset-1"],"startsAt":"2026-12-10T10:00:00Z","endsAt":"2026-12-10T11:00:00Z","bitrateMbps":60}
```

Schedule creation verifies channel and asset references, timestamp ordering, and aggregate concurrent bitrate across every overlapping schedule. Capacity is reusable at adjacent time boundaries. Asset transitions are validated against the lifecycle state machine. Schedules transition from `scheduled` to `airing` and then to `completed`, or can be cancelled; completed/cancelled bookings release reserved capacity. Open incidents mark their channel degraded; resolving them restores healthy status when no other open incident remains. `GET /twin` contains no request-time clock fields and is stable for unchanged persisted inputs.

## Design and documentation

See [architecture](docs/architecture.md) and the [project documentation page](docs/index.html). The `main` branch `/docs` Pages site contains these docs; `.github/workflows/pages.yml` publishes future documentation updates.

This is a deterministic planning/operations model, not an ingest pipeline, traffic shaper, media playout controller, or substitute for production scheduling and rights-management integrations.
