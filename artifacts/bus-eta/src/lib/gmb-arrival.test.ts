import assert from "node:assert/strict";
import test from "node:test";
import { poll, sourceView, type Snapshot } from "./eta-board.ts";
import { STATIONS } from "./stations.ts";
import { sample } from "./eta-log.ts";

const src = STATIONS[0].routes.find(s => s.key === "gmb-28s")!;
const now = Date.parse("2026-12-30T16:00:00+08:00");
const iso = (ms: number) => new Date(now + ms).toISOString();
const slot = (ms: number, diff: number | null = 0, remark = "", seq = 1) => ({
  eta_seq: seq, timestamp: iso(ms), diff, remarks_tc: remark, remarks_en: null,
});
const later = slot(1_200_000, 20, "未開出", 2);
const record = (eta: ReturnType<typeof slot>[]) => ({
  route_id: 2006508, route_seq: 1, stop_seq: 10, enabled: true, eta,
});
const view = (data: Snapshot, at = Date.now(), isError = false) =>
  sourceView(src, { data, isError, isPending: false }, at);
function scenario(t: test.TestContext, first = slot(-5772)) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const state = { stop: record([first, later]), check: undefined as ReturnType<typeof record> | undefined,
    stamp: iso(-420) as string | undefined };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const alt = url.endsWith("/eta/route-stop/2006508/20000018");
    if (!alt && !url.endsWith("/eta/stop/20000018")) throw new Error("wrong stop");
    return Response.json({ generated_timestamp: state.stamp, data: [alt ? state.check ?? state.stop : state.stop] });
  });
  return state;
}

// Relative timings from a zero-minute GMB response, replayed on a synthetic
// 28S record. The response time is simulated, not a confirmed physical arrival.
test("28S first load: a live zero just before receipt is pending, with its own original deadline", async t => {
  const state = scenario(t);
  for (const ms of [-322, -5772, -10000]) {
    state.stop = record([slot(ms), later]);
    const result = await poll(src);
    assert.deepEqual(view(result).rows.map(r => [r.eta, r.unconfirmed]), [[iso(ms), true], [later.timestamp, false]]);
    assert.equal(view(result).status, "partial");
    assert.equal(sample(view(result), now).forecasts?.[0].diff, 0);
    assert.equal(view(result, now + ms + 29_999).rows[0].unconfirmed, true);
    assert.deepEqual(view(result, now + ms + 30_000).rows.map(r => r.eta), [later.timestamp]);
  }
});

test("28S zero survives a blank refresh or failed request without duplicate or clock renewal", async t => {
  const state = scenario(t);
  const first = await poll(src);
  assert.deepEqual(view(first, now, true).rows.map(r => r.unconfirmed), [true]);
  t.mock.timers.tick(3000);
  state.stamp = iso(3000);
  const repeat = await poll(src, first);
  assert.equal(view(repeat).rows.filter(r => r.unconfirmed).length, 1);
  t.mock.timers.tick(10_000);
  state.stamp = iso(13_000);
  state.stop = record([later]);
  const blank = await poll(src, repeat);
  assert.deepEqual(view(blank).rows.map(r => r.eta), [iso(-5772), later.timestamp]);
  assert.deepEqual(view(blank, now + 24_228).rows.map(r => r.eta), [later.timestamp]);
  state.stop = record([slot(9000), later]);
  assert.deepEqual(view(await poll(src, blank)).rows.filter(r => r.unconfirmed).length, 1);
  state.stop = record([slot(21_000), later]);
  assert.deepEqual(view(await poll(src, blank)).rows.map(r => r.unconfirmed), [false, false]);
});

test("wrong direction, wrong stop sequence, scheduled, absent, stale and nonzero entries cannot signal a late arrival", async t => {
  const state = scenario(t);
  for (const bad of [slot(-10001), slot(-600, 1), slot(-600, null), slot(-600, 0, "未開出"),
    slot(-600, 0, "取消"), slot(-600, 0, "Scheduled"), { ...slot(-600), timestamp: "bad" }]) {
    state.stop = record([bad, later]);
    assert.deepEqual(view(await poll(src)).rows.map(r => r.eta), [later.timestamp]);
  }
  for (const override of [{route_seq: 2}, {stop_seq: 9}, {enabled: false}, {route_id: 2006476}]) {
    state.stop = {...record([slot(-500)]), ...override};
    assert.deepEqual(view(await poll(src)).rows, []);
  }
  state.stop = record([slot(-1000)]);
  for (const stamp of [undefined, iso(-31_000), iso(10_000)]) {
    state.stamp = stamp;
    assert.deepEqual(view(await poll(src)).rows, []);
  }
});

test("28S: a later cancellation or shutdown clears a pending zero immediately", async t => {
  const state = scenario(t);
  const initial = await poll(src);
  for (const next of [record([slot(-5772, 0, "取消"), later]), { ...record([]), enabled: false }]) {
    state.stop = next;
    assert.equal(view(await poll(src, initial)).rows.some(r => r.unconfirmed), false);
  }
});

test("an empty stop reply can recover a zero from the matching route check, never as live", async t => {
  const state = scenario(t);
  state.check = record([slot(-5772)]);
  state.stop = record([]);
  const result = await poll(src);
  assert.deepEqual(view(result).rows.map(r => [r.eta,r.unconfirmed]), [[iso(-5772),true]]);
  assert.equal(result.check, "used");
});

test("a complete route check restores a pending zero and matching later schedule together", async t => {
  const state = scenario(t);
  const complete = record([slot(-5000), later]);
  for (const incomplete of [record([later]), record([slot(-5000)])]) {
    state.stop = incomplete;
    state.check = complete;
    const checked = await poll(src);
    assert.deepEqual(view(checked).rows.map(r => r.eta), [iso(-5000), later.timestamp]);
    assert.equal(checked.check, "used");
    state.stop = complete;
    state.check = incomplete;
    assert.deepEqual(view(await poll(src)).rows.map(r => r.eta), [iso(-5000), later.timestamp]);
  }
  state.stop = record([later,slot(1_400_000,23,"未開出",3)]);
  state.check = complete;
  assert.equal(view(await poll(src)).rows.at(-1)?.eta,iso(1_400_000));
});

test("current zero replaces a prior future prediction and cannot extend the deadline with repeated zeros", async t => {
  const state = scenario(t, slot(40_000, 1));
  const old = await poll(src);
  t.mock.timers.tick(10_000);
  state.stamp = iso(9900);
  state.stop = record([slot(5000), later]);
  const current = await poll(src, old);
  assert.equal(view(current).rows[0].eta, iso(5000));
  assert.equal(view(current, now + 35_000).rows[0].eta,later.timestamp);
  t.mock.timers.tick(4000);
  state.stamp = iso(14_000);
  state.stop = record([slot(13_000), later]);
  const repeated = await poll(src, current);
  assert.equal(view(repeated).rows[0].eta,iso(5000));
  assert.equal(view(repeated,now + 35_000).rows[0].eta,later.timestamp);
});

test("a small backwards clock correction never revives a late zero as live", async t => {
  const state = scenario(t, slot(-322));
  state.stamp = iso(-1000);
  const result = await poll(src);
  assert.deepEqual(view(result, now - 500).rows.map(r => r.unconfirmed), [true, false]);
});

test("a timetable-only first slot disappearing early is diagnostic only, with no pending arrival", async t => {
  const state = scenario(t, slot(790_000, 13, "未開出"));
  const before = await poll(src);
  t.mock.timers.tick(42_000);
  state.stamp = iso(42_000);
  state.stop = record([later, slot(2_400_000, 39, "未開出", 3)]);
  const next = await poll(src, before);
  assert.equal(next.disruption, "scheduleShift");
  assert.equal(next.held, undefined);
  assert.deepEqual(view(next).rows.map(e => e.eta), [later.timestamp, iso(2_400_000)]);
  state.stop = record([slot(800_000, 13, "未開出"), later]);
  assert.equal((await poll(src, before)).disruption, undefined);
  state.stop = record([slot(760_000, 12), later]);
  assert.equal((await poll(src, before)).disruption, undefined);
});

test("the route check cannot undo explicit stop cancellation of a zero-minute arrival", async t => {
  const state = scenario(t);
  state.stop = record([slot(-5772,0,"取消"), later]);
  state.check = record([slot(-5772), later]);
  assert.deepEqual(view(await poll(src)).rows.map(r => r.eta),[later.timestamp]);
  state.stop = record([slot(-5772), later]);
  state.check = record([slot(-5772,0,"取消"), later]);
  assert.deepEqual(view(await poll(src)).rows.map(r => r.eta),[later.timestamp]);
});

test("normal changeover, a mixed live feed and a late zero never count as an early timetable loss", async t => {
  const state = scenario(t);
  for (const remaining of [100, 90_000, 90_001, 790_000]) {
    state.stop = record([slot(remaining, Math.round(remaining/60_000), "未開出"), later]);
    const before = await poll(src);
    state.stop = record([later]);
    assert.equal((await poll(src, before)).disruption, remaining > 90_000 ? "scheduleShift" : undefined);
    state.stop = record([slot(-5772), later]);
    assert.equal((await poll(src, before)).disruption, undefined);
    state.stop = record([later,slot(1_500_000,25,"",3)]);
    assert.notEqual((await poll(src, before)).disruption, "scheduleShift");
  }
});

test("a normal first expiry never relabels the previous second and third slots as an early loss", async t => {
  const state = scenario(t);
  const third = slot(2_400_000,40,"未開出",3);
  state.stop = record([slot(500,0,"未開出"), later, third]);
  const before = await poll(src);
  t.mock.timers.tick(15_000);
  state.stamp = iso(15_000);
  state.stop = record([third]);
  assert.equal((await poll(src, before)).disruption, undefined);
});
