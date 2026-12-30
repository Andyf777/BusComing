import test from "node:test";
import assert from "node:assert/strict";
import { RecentSamples, REPORT_KEY, clearReports, readReports, saveReport, type Report } from "./eta-log.ts";
import { sourceView } from "./eta-board.ts";
import { STATIONS } from "./stations.ts";

const now = Date.parse("2026-12-29T12:01:05+08:00");
const observation: Report = { station: "aberdeen", route: "103", at: now, observation: "missed", samples: [] };
function storage(t: test.TestContext) {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return values;
}

test("the in-memory history is time and count bounded and isolates operator and station", () => {
  const history = new RecentSamples();
  const query = { isPending: false, isError: true };
  for (const source of [...STATIONS[0].routes, ...STATIONS[1].routes]) {
    for (let i = 100; i >= 0; i--) history.record(sourceView(source, query, now), now - i * 15_000);
  }
  const data = history.capture(["ctb-103", "kmb-103"], now);
  assert.equal(data.length, 82);
  assert.equal(data[0].at, now - 600_000);
  assert.ok(data.every(s => s.key.endsWith("-103") && s.status === "error"));
  assert.deepEqual(history.capture(["shuttle-tsuen-wan"], now), []);
  assert.deepEqual(history.capture(["ctb-103"], now + 601_000), []);
  history.clear();
  assert.deepEqual(history.capture(["ctb-103"], now), []);
});

test("reports are limited to 20, expire on read, and clearing preserves unrelated storage", t => {
  const db = storage(t);
  db.set("unrelated", "keep");
  db.set(REPORT_KEY, "malformed");
  assert.deepEqual(readReports(now), []);
  for (let i = 0; i < 25; i++) assert.equal(saveReport({ ...observation, at: now + i }), true);
  const saved = readReports(now + 30);
  assert.equal(saved.length, 20);
  assert.equal(saved[0].at, now + 5);
  assert.deepEqual(readReports(now + 604_800_030), []);
  assert.equal(db.get(REPORT_KEY), "[]");
  saveReport(observation);
  assert.ok(clearReports());
  assert.deepEqual([...db], [["unrelated", "keep"]]);
});

test("blocked storage does not crash the board or claim to save a report", t => {
  storage(t);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("unavailable"); } });
  assert.deepEqual(readReports(now), []);
  assert.equal(saveReport(observation), false);
  assert.equal(clearReports(), false);
});
