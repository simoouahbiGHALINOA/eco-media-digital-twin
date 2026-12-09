import { createServer } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const port = Number(process.env.PORT ?? 4174);
const assetStates = new Set(["ingested", "editing", "approved", "published", "archived", "blocked"]);
const transitions = {
  ingested: new Set(["editing", "blocked"]),
  editing: new Set(["approved", "blocked"]),
  approved: new Set(["editing", "published", "blocked"]),
  published: new Set(["archived", "blocked"]),
  archived: new Set(),
  blocked: new Set(["editing", "approved"]),
};
const activeScheduleStates = new Set(["scheduled", "airing"]);
const scheduleTransitions = { scheduled: new Set(["airing", "cancelled"]), airing: new Set(["completed", "cancelled"]), completed: new Set(), cancelled: new Set() };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(422, `${field} is required`);
  return value.trim();
}

function requireRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, `${label} must be a JSON object`);
  return value;
}

function findById(items, id, label) {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) throw new HttpError(404, `${label} not found`);
  return item;
}

function validTime(value, field) {
  const text = requireText(value, field);
  const time = Date.parse(text);
  if (!Number.isFinite(time)) throw new HttpError(422, `${field} must be a valid ISO-8601 timestamp`);
  return { text, time };
}

function addChannel(store, input) {
  const id = requireText(input.id, "id");
  if (store.channels.some((item) => item.id === id)) throw new HttpError(409, "channel id already exists");
  const capacityMbps = Number(input.capacityMbps);
  if (!Number.isFinite(capacityMbps) || capacityMbps <= 0) throw new HttpError(422, "capacityMbps must be a positive number");
  const channel = { id, name: requireText(input.name, "name"), capacityMbps };
  store.channels.push(channel);
  return channel;
}

function addAsset(store, input) {
  const id = requireText(input.id, "id");
  if (store.assets.some((item) => item.id === id)) throw new HttpError(409, "asset id already exists");
  const state = input.state ?? "ingested";
  if (!assetStates.has(state)) throw new HttpError(422, `state must be one of ${[...assetStates].join(", ")}`);
  const asset = { id, title: requireText(input.title, "title"), kind: requireText(input.kind, "kind"), durationSeconds: Number(input.durationSeconds), state };
  if (!Number.isFinite(asset.durationSeconds) || asset.durationSeconds <= 0) throw new HttpError(422, "durationSeconds must be a positive number");
  store.assets.push(asset);
  return asset;
}

function ensureCapacity(store, channel, candidate) {
  const schedules = store.schedules.filter((schedule) => schedule.channelId === channel.id && activeScheduleStates.has(schedule.state));
  schedules.push(candidate);
  const events = [];
  for (const schedule of schedules) {
    const start = Date.parse(schedule.startsAt);
    const end = Date.parse(schedule.endsAt);
    events.push({ time: start, rate: schedule.bitrateMbps });
    events.push({ time: end, rate: -schedule.bitrateMbps });
  }
  events.sort((left, right) => left.time - right.time || left.rate - right.rate);
  let load = 0;
  for (const event of events) {
    load += event.rate;
    if (load > channel.capacityMbps + Number.EPSILON) throw new HttpError(409, `channel capacity exceeded: ${load} Mbps > ${channel.capacityMbps} Mbps`);
  }
}

function addSchedule(store, input) {
  const id = requireText(input.id, "id");
  if (store.schedules.some((item) => item.id === id)) throw new HttpError(409, "schedule id already exists");
  const channel = findById(store.channels, requireText(input.channelId, "channelId"), "channel");
  if (!Array.isArray(input.assetIds) || input.assetIds.length === 0) throw new HttpError(422, "assetIds must contain at least one asset");
  const assetIds = [...new Set(input.assetIds.map((id) => requireText(id, "assetId")))];
  if (assetIds.length !== input.assetIds.length) throw new HttpError(422, "assetIds must not contain duplicates");
  for (const assetId of assetIds) {
    const asset = findById(store.assets, assetId, "asset");
    if (!new Set(["approved", "published"]).has(asset.state)) throw new HttpError(409, `asset ${assetId} must be approved or published before scheduling`);
  }
  const startsAt = validTime(input.startsAt, "startsAt");
  const endsAt = validTime(input.endsAt, "endsAt");
  if (startsAt.time >= endsAt.time) throw new HttpError(422, "endsAt must be later than startsAt");
  const bitrateMbps = Number(input.bitrateMbps);
  if (!Number.isFinite(bitrateMbps) || bitrateMbps <= 0) throw new HttpError(422, "bitrateMbps must be a positive number");
  const schedule = { id, channelId: channel.id, assetIds, startsAt: startsAt.text, endsAt: endsAt.text, bitrateMbps, state: "scheduled" };
  ensureCapacity(store, channel, schedule);
  store.schedules.push(schedule);
  return schedule;
}

function addIncident(store, input) {
  const id = requireText(input.id, "id");
  if (store.incidents.some((item) => item.id === id)) throw new HttpError(409, "incident id already exists");
  const channelId = requireText(input.channelId, "channelId");
  findById(store.channels, channelId, "channel");
  const scheduleId = input.scheduleId === undefined ? null : requireText(input.scheduleId, "scheduleId");
  if (scheduleId && findById(store.schedules, scheduleId, "schedule").channelId !== channelId) throw new HttpError(422, "schedule does not belong to channel");
  const severity = Number(input.severity);
  if (!Number.isInteger(severity) || severity < 1 || severity > 5) throw new HttpError(422, "severity must be an integer from 1 to 5");
  const incident = { id, channelId, scheduleId, kind: requireText(input.kind, "kind"), severity, description: requireText(input.description, "description"), state: "open" };
  store.incidents.push(incident);
  return incident;
}

function twinSnapshot(store) {
  const channels = [...store.channels].sort((a, b) => a.id.localeCompare(b.id)).map((channel) => {
    const schedules = store.schedules.filter((item) => item.channelId === channel.id && activeScheduleStates.has(item.state));
    const peakLoadMbps = schedules.reduce((peak, schedule, index) => {
      const at = Date.parse(schedule.startsAt);
      const load = schedules.filter((item) => Date.parse(item.startsAt) <= at && Date.parse(item.endsAt) > at).reduce((sum, item) => sum + item.bitrateMbps, 0);
      return Math.max(peak, load, index === 0 ? schedule.bitrateMbps : 0);
    }, 0);
    const incidents = store.incidents.filter((item) => item.channelId === channel.id && item.state === "open").sort((a, b) => a.id.localeCompare(b.id));
    return { ...channel, peakLoadMbps, availableMbps: Math.max(0, channel.capacityMbps - peakLoadMbps), utilization: channel.capacityMbps ? peakLoadMbps / channel.capacityMbps : 0, health: incidents.length ? "degraded" : "healthy", openIncidentIds: incidents.map((item) => item.id) };
  });
  return {
    channels,
    assets: [...store.assets].sort((a, b) => a.id.localeCompare(b.id)),
    schedules: [...store.schedules].sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id)),
    incidents: [...store.incidents].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function emptyStore() {
  return { channels: [], assets: [], schedules: [], incidents: [] };
}

async function readStore(file) {
  try {
    const store = JSON.parse(await readFile(file, "utf8"));
    if (!["channels", "assets", "schedules", "incidents"].every((key) => Array.isArray(store[key]))) throw new Error("invalid digital twin database shape");
    return store;
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore();
    throw error;
  }
}

async function writeStore(file, store) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await rename(temporary, file);
}

async function readBody(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 1_000_000) throw new HttpError(413, "request body exceeds 1 MB");
  }
  try {
    return requireRecord(JSON.parse(text), "request body");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "request body must be valid JSON");
  }
}

function send(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export function createApp({ dataDirectory = path.resolve(process.env.ECO_DATA_DIR ?? ".data") } = {}) {
  const file = path.join(dataDirectory, "media-digital-twin.json");
  let queue = Promise.resolve();
  const transact = (operation) => {
    const result = queue.then(async () => {
      const store = await readStore(file);
      const value = operation(store);
      if (value.write) await writeStore(file, store);
      return value.result;
    });
    queue = result.catch(() => {});
    return result;
  };

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "GET" && url.pathname === "/health") return send(response, 200, { status: "ok", service: "eco-media-digital-twin" });
      if (request.method === "GET" && url.pathname === "/twin") {
        const snapshot = await transact((store) => ({ result: twinSnapshot(store) }));
        return send(response, 200, snapshot);
      }
      const collection = { channels: ["channels", addChannel], assets: ["assets", addAsset], schedules: ["schedules", addSchedule], incidents: ["incidents", addIncident] };
      if (parts.length <= 1 && collection[parts[0]]) {
        const [key, add] = collection[parts[0]];
        if (request.method === "GET") {
          const result = await transact((store) => ({ result: { records: store[key] } }));
          return send(response, 200, result);
        }
        if (request.method === "POST") {
          const input = await readBody(request);
          const record = await transact((store) => ({ result: add(store, input), write: true }));
          return send(response, 201, record);
        }
      }
      if (parts[0] === "assets" && parts.length === 3 && parts[2] === "transition" && request.method === "POST") {
        const input = await readBody(request);
        const asset = await transact((store) => {
          const item = findById(store.assets, parts[1], "asset");
          const nextState = requireText(input.state, "state");
          if (!transitions[item.state].has(nextState)) throw new HttpError(409, `asset cannot transition from ${item.state} to ${nextState}`);
          item.state = nextState;
          return { result: item, write: true };
        });
        return send(response, 200, asset);
      }
      if (parts[0] === "schedules" && parts.length === 3 && parts[2] === "transition" && request.method === "POST") {
        const input = await readBody(request);
        const schedule = await transact((store) => {
          const item = findById(store.schedules, parts[1], "schedule");
          const nextState = requireText(input.state, "state");
          if (!scheduleTransitions[item.state]?.has(nextState)) throw new HttpError(409, `schedule cannot transition from ${item.state} to ${nextState}`);
          item.state = nextState;
          return { result: item, write: true };
        });
        return send(response, 200, schedule);
      }      if (parts[0] === "incidents" && parts.length === 3 && parts[2] === "resolve" && request.method === "POST") {
        const input = await readBody(request);
        const incident = await transact((store) => {
          const item = findById(store.incidents, parts[1], "incident");
          if (item.state !== "open") throw new HttpError(409, "incident is already resolved");
          item.state = "resolved";
          item.resolution = requireText(input.resolution, "resolution");
          return { result: item, write: true };
        });
        return send(response, 200, incident);
      }
      return send(response, 404, { error: "not found" });
    } catch (error) {
      return send(response, error instanceof HttpError ? error.status : 500, { error: error.message || "internal server error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  createApp().listen(port, "127.0.0.1", () => console.log(`eco-media-digital-twin listening on http://127.0.0.1:${port}`));
}
