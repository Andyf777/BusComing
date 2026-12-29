import test from "node:test";
import assert from "node:assert/strict";
import { boardView, poll, sourceView, type RouteSource, type Snapshot } from "./eta-board.ts";
import { getGmbForecast, getCtbEta, getKmbEta, REQUEST_MS, type EtaEntry } from "./ctb-api.ts";
import { STATIONS } from "./stations.ts";
import { formatTime, formatEta } from "./utils.ts";

const now = Date.parse("2026-12-29T11:56:15+08:00");
const iso = (seconds: number) => new Date(now + seconds * 1000).toISOString();
const entry = (seconds: number, remark = "", seq = 1): EtaEntry => ({
  co: "CTB", route: "952", dir: "O", stop: "001893",
  dest_tc: "銅鑼灣", dest_en: "Causeway Bay", eta_seq: seq,
  eta: iso(seconds), data_timestamp: iso(-5), rmk_tc: remark, rmk_en: "",
});
const result = (entries: EtaEntry[], receivedAt = now): Snapshot => ({ via: "proxy", entries, receivedAt });
const source = (data: Snapshot, checkFn?: RouteSource["checkFn"]): RouteSource =>
  ({ key: "ctb-952", type: "bus", displayRoute: "952", fetchFn: async () => data, checkFn });
const ok = (data: Snapshot) => ({ isPending: false, isError: false, data });
const previous = result([entry(60), entry(420, "", 2)], now - 15_000);
const outage = async (): Promise<never> => { throw new Error("unreachable"); };

function clock(t: test.TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
}

test("configured stops, routes, source count and directions stay fixed", async t => {
  clock(t);
  assert.deepEqual(STATIONS.map(s => [s.label, s.ctbStopId, ...s.routes.map(r => r.displayRoute)]), [
    ["鴨巴甸街", "001016", "13", "40M", "103", "103", "10", "28", "28S", "22", "22", "22S", "22S", "31"],
    ["小欖", "001893", "952", "140M", "穿梭"],
  ]);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    const kmb = url.includes("kmb");
    const row = { ...entry(60), route: "103", co: kmb ? "KMB" : "CTB", stop: kmb ? undefined : "001016" };
    return Response.json({ data: [row, { ...row, dir: "I" }, { ...row, dir: "I", service_type: 2 }] });
  });
  const [ctb, kmb] = await Promise.all(STATIONS[0].routes.slice(2, 4).map(s => poll(s)));
  assert.deepEqual(urls, ["/api/ctb/eta/CTB/001016/103", "/api/kmb/eta/2ECC1DBA0C28E93C/103/1"]);
  assert.deepEqual(ctb.entries.map(e => e.dir), ["O"]);
  assert.deepEqual(kmb.entries.map(e => e.dir), ["I"]);
});

test("two independent 22 variants and two slots survive equal ETAs, exact duplicates do not", async t => {
  clock(t);
  const routes = STATIONS[0].routes.filter(s => s.displayRoute === "22");
  const a = await poll(source(result([entry(60), entry(60), entry(60, "", 2)])));
  const view = boardView(routes, [ok(a), ok(result([entry(60)]))], now);
  assert.deepEqual(view.rows.map(r => r.source), ["gmb-22a", "gmb-22a", "gmb-22b"]);
});

test("pending and broken sources never suppress healthy rows or mask a 103 outage", () => {
  const routes = STATIONS[0].routes.slice(2, 4);
  for (const pending of [true, false]) {
    const view = boardView(routes, [ok(previous), { isPending: pending, isError: !pending }], now);
    assert.equal(view.rows.length, 2);
    assert.equal(view.routeStatus("103"), pending ? "loading" : "error");
    assert.equal(view.lastUpdatedAt, 0);
  }
});

test("shuttle runs locally without making stale network data active", () => {
  const sources = STATIONS[1].routes;
  const stale = result([entry(-90), entry(300)], now - 95_000);
  const view = boardView(sources, [ok(stale), ok(result([])), ok(result([entry(300)]))], now);
  assert.equal(view.partial, true);
  assert.equal(view.lastUpdatedAt, now - 95_000);
  assert.deepEqual(view.rows.map(r => r.source), ["shuttle-tsuen-wan"]);
  assert.equal(formatEta(iso(-90), now), "-");
  assert.equal(formatEta("bogus", now), "-");
  assert.equal(formatTime(iso(0)), "11:56");
});

test("missing near departure while a later one remains is held once without renewing the clock", async t => {
  clock(t);
  const src = source(result([entry(420)]));
  const first = await poll(src, previous);
  const second = await poll(src, first);
  assert.equal(second.held?.seenAt, now - 15_000);
  assert.deepEqual(sourceView(src, ok(second), now).rows.map(e => [e.eta, e.unconfirmed]),
    [[iso(60), true], [iso(420), false]]);
  assert.equal(sourceView(src, ok(second), now).status, "partial");
  assert.equal(sourceView(src, ok(second), now + 45_000).rows.length, 0);
  assert.equal((await poll(source(result([entry(85)])), second)).held, undefined);
});

test("cached errors, elapsed ETAs and invalid dates never count down as live", async t => {
  clock(t);
  const src = source(previous);
  const failed = sourceView(src, { ...ok(previous), isError: true }, now);
  assert.deepEqual(failed.rows.map(r => r.unconfirmed), [true]);
  const past = result([entry(-2)], now - 5_000);
  assert.equal(sourceView(src, ok(past), now).rows[0].unconfirmed, true);
  assert.equal(sourceView(src, ok(past), now + 28_000).rows.length, 0);
  const invalid = await poll(source(result([{ ...entry(1), eta: "bad" }, { ...entry(2), eta: null }])));
  assert.deepEqual(invalid.entries, []);
});

test("explicit cancellations, disabled service, schedules and distant forecasts cannot become holds", async t => {
  clock(t);
  const disabled = { ...result([]), availability: "disabled" as const };
  for (const next of [disabled, result([entry(60, "班次取消"), entry(420)])]) {
    const src = source(next, outage);
    const snapshot = await poll(src, previous);
    assert.equal(snapshot.held, undefined);
    assert.equal(snapshot.check, undefined);
    assert.ok(snapshot.entries.every(e => e.eta !== iso(60)));
  }
  for (const e of [entry(60, "原定班次"), entry(60, "未開出"), entry(600)]) {
    assert.equal((await poll(source(result([])), result([e]))).held, undefined);
  }
});

test("scheduled-only 140M recovers an earlier prediction using a single matching response", async t => {
  clock(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    const alt = url.includes("route-stop");
    const slot = (seconds: number, seq: number) => ({ eta_seq: seq, timestamp: iso(seconds), remarks_tc: seconds === 462 ? null : "未開出" });
    const eta = alt ? [slot(462, 1), slot(750, 2), slot(1650, 3)] : [slot(750, 1), slot(1650, 2), slot(2550, 3)];
    const record = { route_id: alt ? undefined : 2004598, route_seq: 1, stop_seq: 11, enabled: true, eta };
    return Response.json({ generated_timestamp: iso(alt ? 0 : -5), data: [
      { ...record, enabled: false }, { ...record, route_seq: 2, eta: [slot(10, 1)] },
      { ...record, stop_seq: 2, eta: [slot(10, 1)] }, record,
    ] });
  });
  const current = await poll(STATIONS[1].routes[1]);
  assert.deepEqual(urls, ["https://data.etagmb.gov.hk/eta/stop/20002043", "https://data.etagmb.gov.hk/eta/route-stop/2004598/20002043"]);
  assert.equal(current.check, "used");
  assert.equal(current.checkReason, "scheduled");
  assert.equal(current.generatedAt, now);
  assert.equal(current.entries[0].data_timestamp, "");
  assert.deepEqual(current.entries.map(e => e.eta), [iso(462), iso(750), iso(1650)]);
});

test("healthy source skips cross-check, gap triggers one, empty polls are rate limited", async t => {
  clock(t);
  let calls = 0;
  const check = async () => { calls++; return result([entry(65)]); };
  await poll(source(previous, check));
  assert.equal(calls, 0);
  const next = await poll(source(result([entry(420)]), check), previous);
  assert.equal(next.checkReason, "gap");
  assert.equal(next.held, undefined);
  assert.equal(calls, 1);
  const empty = source(result([]), async () => { calls++; return result([]); });
  const first = await poll(empty);
  await poll(empty, first);
  assert.equal(calls, 2);
  t.mock.timers.tick(46_000);
  await poll(empty, first);
  assert.equal(calls, 3);
});

test("slower stale alternate or check failure cannot replace a valid primary", async t => {
  clock(t);
  const primary = { ...result([entry(420, "未開出")]), generatedAt: now };
  for (const check of [outage, async () => ({ ...result([entry(10)]), generatedAt: now - 10_000 })]) {
    const next = await poll(source(primary, check));
    assert.deepEqual(next.entries, primary.entries);
  }
  await assert.rejects(poll(source({ ...primary, generatedAt: now - 5000 }), primary), /Out-of-order/);
});

test("GMB aborts hung requests, shares the fallback and releases the stop lock", async t => {
  clock(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(url);
    if (urls.length === 1) return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return Response.json({ data: [] });
  });
  const target = { stopId: 20002043, routeId: 2004598, destTc: "青衣站", destEn: "Tsing Yi", routeSeq: 1, stopSeq: 11 };
  const pending = [getGmbForecast(target), getGmbForecast(target)];
  t.mock.timers.tick(REQUEST_MS);
  assert.deepEqual((await Promise.all(pending)).map(f => f.via), ["proxy", "proxy"]);
  assert.equal(urls.length, 2);
  assert.equal((await getGmbForecast(target)).via, "direct");
});

test("stale or malformed responses use one bounded alternate path per bus operator", async t => {
  clock(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    if (url.startsWith("/api/ctb")) return Response.json({ data: [entry(60)], generated_timestamp: iso(-95) });
    if (url.startsWith("/api/kmb")) return Response.json({ data: {} });
    return Response.json({ data: url.includes("kmb") ? [] : [entry(60)] });
  });
  assert.equal((await getCtbEta("CTB", "001893", "952", "O")).via, "direct");
  assert.equal((await getKmbEta("2ECC1DBA0C28E93C", "103", "I")).via, "direct");
  assert.deepEqual(urls.slice(1, 2), ["https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/001893/952"]);
  assert.equal(urls[3], "https://data.etabus.gov.hk/v1/transport/kmb/eta/2ECC1DBA0C28E93C/103/1");
  assert.equal(urls.length, 4);
});

test("elapsed raw first slot cannot suppress a later near arrival on a gap or error", async t => {
  clock(t);
  const last = result([entry(-25), entry(45), entry(420)], now - 15_000);
  const src = source(result([entry(420)]), async () => result([entry(46), entry(420)]));
  const checked = await poll(src, last);
  assert.equal(checked.check, "used");
  assert.equal(checked.entries[0].eta, iso(46));
  const gap = await poll(source(result([entry(420)])), last);
  assert.equal(gap.held?.entry.eta, iso(45));
  assert.equal(gap.held?.seenAt, last.receivedAt);
  const onError = sourceView(src, { ...ok(last), isError: true }, now);
  assert.deepEqual(onError.rows.map(e => [e.eta, e.unconfirmed]), [[iso(45), true]]);
});

test("rapid Sync does not evict 140M recovery or renew its age or defer the next normal check", async t => {
  clock(t);
  let calls = 0;
  let generatedAt = now - 5000;
  const src = {
    ...source(result([])),
    fetchFn: async () => ({ ...result([entry(750, "未開出")], Date.now()), generatedAt }),
    checkFn: async (): Promise<Snapshot> => {
      calls++;
      return { ...result([entry(462), entry(750, "未開出")], Date.now()), generatedAt: Date.now(), via: "route-stop" };
    },
  };
  let last = await poll(src);
  for (const delta of [1000, 2000]) {
    t.mock.timers.tick(delta);
    last = await poll(src, last);
    assert.equal(last.entries[0].eta, iso(462));
    assert.equal(last.receivedAt, now);
    generatedAt = Date.now();
  }
  assert.equal(calls, 1);
  t.mock.timers.tick(12_000);
  last = await poll(src, last);
  assert.equal(calls, 2);
  assert.equal(last.receivedAt, now + 15_000);
  const disabled = await poll({ ...src, fetchFn: async () => ({ ...result([], Date.now()), availability: "disabled" }) }, last);
  assert.equal(disabled.entries.length, 0);
});

test("rejected checks retain per-source cooldown even without any cached response", async t => {
  clock(t);
  let calls = 0;
  const routes = Array.from({ length: 8 }, (_, i) => ({
    ...source(result([])), key: "gmb-" + i, fetchFn: outage,
    checkFn: async () => { calls++; return outage(); },
  }));
  for (const delta of [0, 1000, 15000, 15000]) {
    t.mock.timers.tick(delta);
    await Promise.all(routes.map(s => assert.rejects(poll(s))));
  }
  assert.equal(calls, 8);
  t.mock.timers.tick(15_000);
  await Promise.all(routes.map(s => assert.rejects(poll(s))));
  assert.equal(calls, 16);
});

test("a bus due between polls remains unconfirmed briefly and never beyond ETA plus 30s", async t => {
  clock(t);
  const before = result([entry(-5), entry(420)], now - 15_000);
  const src = source(result([entry(420)]));
  const current = await poll(src, before);
  assert.equal(current.held?.entry.eta, iso(-5));
  assert.equal(sourceView(src, ok(current), now + 24_000).rows[0].unconfirmed, true);
  assert.deepEqual(sourceView(src, ok(current), now + 25_000).rows.map(e => e.eta), [iso(420)]);
});

test("a missing distant first slot triggers a targeted check but is never retained on failure", async t => {
  clock(t);
  const next = await poll(source(result([entry(1080)]), outage), result([entry(600), entry(1080)]));
  assert.equal(next.checkReason, "gap");
  assert.equal(next.check, "failed");
  assert.equal(next.held, undefined);
});

test("a rapid poll with both stop paths down cannot present a cached recovery as live", async t => {
  clock(t);
  let checks = 0;
  const src = source(result([entry(420, "未開出")]), async () => {
    checks++;
    return { ...result([entry(45), entry(420)]), via: "route-stop" };
  });
  const last = await poll(src);
  t.mock.timers.tick(1000);
  await assert.rejects(poll({ ...src, fetchFn: outage }, last), /unavailable/);
  const failed = sourceView(src, { ...ok(last), isError: true }, Date.now());
  assert.equal(failed.status, "error");
  assert.deepEqual(failed.rows.map(r => [r.eta, r.unconfirmed]), [[iso(45), true]]);
  assert.equal(checks, 1);
});
