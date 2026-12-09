import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createApp } from "../src/server.mjs";

async function fixture(t) {
  const dataDirectory = await mkdtemp(path.join(process.cwd(), ".test-media-"));
  const server = createApp({ dataDirectory });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDirectory, { recursive: true, force: true });
  });
  async function request(url, method = "GET", body) {
    const response = await fetch(`${baseUrl}${url}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  return { request };
}

async function setupChannelAndAssets(request) {
  assert.equal((await request("/channels", "POST", { id: "channel-1", name: "World News", capacityMbps: 100 })).status, 201);
  for (const id of ["asset-1", "asset-2", "asset-3"]) {
    const asset = await request("/assets", "POST", { id, title: `Program ${id}`, kind: "video", durationSeconds: 1800 });
    assert.equal(asset.status, 201);
    assert.equal((await request(`/assets/${id}/transition`, "POST", { state: "editing" })).status, 200);
    assert.equal((await request(`/assets/${id}/transition`, "POST", { state: "approved" })).status, 200);
  }
}

const start = "2026-12-10T10:00:00Z";
const middle = "2026-12-10T10:30:00Z";
const end = "2026-12-10T11:00:00Z";

test("channel schedule capacity accounts for aggregate overlapping loads", async (t) => {
  const { request } = await fixture(t);
  await setupChannelAndAssets(request);
  const first = await request("/schedules", "POST", { id: "schedule-1", channelId: "channel-1", assetIds: ["asset-1"], startsAt: start, endsAt: end, bitrateMbps: 60 });
  assert.equal(first.status, 201);
  assert.equal((await request("/schedules", "POST", { id: "schedule-2", channelId: "channel-1", assetIds: ["asset-2"], startsAt: middle, endsAt: end, bitrateMbps: 30 })).status, 201);
  const overCapacity = await request("/schedules", "POST", { id: "schedule-3", channelId: "channel-1", assetIds: ["asset-3"], startsAt: middle, endsAt: end, bitrateMbps: 20 });
  assert.equal(overCapacity.status, 409);
  assert.match(overCapacity.body.error, /capacity exceeded/);
  const snapshot = await request("/twin");
  assert.equal(snapshot.body.channels[0].peakLoadMbps, 90);
  assert.equal(snapshot.body.channels[0].availableMbps, 10);
  assert.deepEqual(snapshot.body, (await request("/twin")).body);
});

test("asset state machine rejects illegal transitions and incidents affect channel health", async (t) => {
  const { request } = await fixture(t);
  await setupChannelAndAssets(request);
  assert.equal((await request("/assets/asset-1/transition", "POST", { state: "archived" })).status, 409);
  assert.equal((await request("/schedules", "POST", { id: "schedule-1", channelId: "channel-1", assetIds: ["asset-1"], startsAt: start, endsAt: end, bitrateMbps: 70 })).status, 201);
  const created = await request("/incidents", "POST", { id: "incident-1", channelId: "channel-1", scheduleId: "schedule-1", kind: "uplink_degradation", severity: 4, description: "Primary uplink packet loss" });
  assert.equal(created.status, 201);
  let snapshot = await request("/twin");
  assert.equal(snapshot.body.channels[0].health, "degraded");
  assert.deepEqual(snapshot.body.channels[0].openIncidentIds, ["incident-1"]);
  const resolved = await request("/incidents/incident-1/resolve", "POST", { resolution: "Switched to redundant uplink" });
  assert.equal(resolved.body.state, "resolved");
  snapshot = await request("/twin");
  assert.equal(snapshot.body.channels[0].health, "healthy");
});

test("schedule lifecycle releases booked capacity when a programme completes", async (t) => {
  const { request } = await fixture(t);
  await setupChannelAndAssets(request);
  assert.equal((await request("/schedules", "POST", { id: "schedule-1", channelId: "channel-1", assetIds: ["asset-1"], startsAt: start, endsAt: end, bitrateMbps: 70 })).status, 201);
  assert.equal((await request("/schedules/schedule-1/transition", "POST", { state: "airing" })).body.state, "airing");
  assert.equal((await request("/schedules/schedule-1/transition", "POST", { state: "completed" })).body.state, "completed");
  const replacement = await request("/schedules", "POST", { id: "schedule-2", channelId: "channel-1", assetIds: ["asset-2"], startsAt: start, endsAt: end, bitrateMbps: 90 });
  assert.equal(replacement.status, 201);
  assert.equal((await request("/schedules/schedule-2/transition", "POST", { state: "completed" })).status, 409);
});
test("schedules require approved assets and valid time windows", async (t) => {
  const { request } = await fixture(t);
  assert.equal((await request("/channels", "POST", { id: "channel-1", name: "World News", capacityMbps: 100 })).status, 201);
  assert.equal((await request("/assets", "POST", { id: "asset-1", title: "Draft", kind: "video", durationSeconds: 30 })).status, 201);
  const notApproved = await request("/schedules", "POST", { id: "bad-1", channelId: "channel-1", assetIds: ["asset-1"], startsAt: start, endsAt: end, bitrateMbps: 10 });
  assert.equal(notApproved.status, 409);
  assert.equal((await request("/assets/asset-1/transition", "POST", { state: "editing" })).status, 200);
  assert.equal((await request("/assets/asset-1/transition", "POST", { state: "approved" })).status, 200);
  const invalidWindow = await request("/schedules", "POST", { id: "bad-2", channelId: "channel-1", assetIds: ["asset-1"], startsAt: end, endsAt: start, bitrateMbps: 10 });
  assert.equal(invalidWindow.status, 422);
  assert.deepEqual((await request("/schedules")).body.records, []);
});
