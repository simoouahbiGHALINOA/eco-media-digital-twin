# Architecture

## Domain state

The persisted document has four ordered collections: channels, assets, schedules, and incidents. Domain operations validate references and invariants before a single atomic JSON file replacement. Requests within each server instance are serialized through a promise queue to prevent concurrent read-modify-write updates from losing records.

## Digital twin

`GET /twin` constructs a projection from persisted records, sorting each collection by stable keys. Per-channel peak utilization is computed at schedule start boundaries from all simultaneously active scheduled/airing items. A schedule is admitted only if the capacity event sweep stays within the channel's configured Mbps limit. Events at a shared boundary apply ended load before starting load, allowing back-to-back bookings without false overlap.

Assets follow explicit transitions: ingested to editing, editing to approved, approved to editing or published, published to archived; blocked assets can re-enter editing or approval. Schedules reference approved/published assets and move from scheduled to airing, then completed, or can be cancelled; only scheduled/airing items reserve bandwidth. Open incidents are projected into each channel's health and open-incident identifiers; resolving the last open incident restores healthy status.

## HTTP boundary and durability

The dependency-free Node HTTP service validates JSON objects, required fields, IDs, numeric ranges and ISO-8601 schedule times. Domain conflicts return 409, invalid inputs return 422, and missing records return 404. Persisted state is written to a sibling temporary file and renamed over the database file. The default database path is `.data/media-digital-twin.json`; `ECO_DATA_DIR` can isolate deployments and tests.

The model is deliberately deterministic: snapshots sort records and do not include wall-clock timestamps, random IDs, or generated telemetry. Callers provide IDs and incident details, so equal inputs and stored state yield equal snapshots.

## Validation and deployment

`npm run lint` syntax-checks the service and tests; `npm test` exercises the HTTP API and domain constraints; `npm run build` runs both. GitHub Actions uses Node.js 22. Static documentation is served from `docs/` on the `main` branch, with a Pages workflow for future documentation updates.
