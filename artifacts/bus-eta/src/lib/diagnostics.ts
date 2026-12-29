import type { RouteSource, Snapshot } from "./eta-board.ts";
import type { Report } from "./eta-log.ts";
import type { UpstreamEvidence } from "./upstream.ts";

export const DIAGNOSTIC_KEY = "buscoming.v1.4.diagnostics";
export const RESET_KEY = "buscoming.v1.4.reset";
const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const LIMIT = 120;
const labels = {
  disappeared: "首班消失", jump: "預報跳動", outage: "資料中斷",
  recovered: "核對後補回", upstream: "上一站連續有預報",
} as const;
export const eventLabel = (kind: keyof typeof labels) => labels[kind];

interface Point {
  station: string;
  route: string;
  at: number;
}
interface Incident extends Point {
  kind: keyof typeof labels;
  source: string;
  before?: string | null;
  after?: string | null;
  upstream?: UpstreamEvidence;
}
interface Bucket extends Point {
  polls: number;
  success: number;
  empty: number;
  upstreamChecks: number;
}
export interface History {
  events: Incident[];
  buckets: Bucket[];
}
function empty(): History { return { events: [], buckets: [] }; }

function validPoint(p: Point, now: number) {
  return p && typeof p.station === "string" && typeof p.route === "string" &&
    Number.isFinite(p.at) && p.at <= now && p.at > now - WEEK;
}

function bounded(data: History, now: number): History {
  return {
    events: data.events.filter(v => validPoint(v, now) && typeof v.source === "string" &&
      Object.hasOwn(labels, v.kind)).slice(-LIMIT),
    buckets: data.buckets.filter(v => validPoint(v, now) &&
      [v.polls, v.success, v.empty, v.upstreamChecks].every(n => Number.isSafeInteger(n) && n >= 0) &&
      v.success <= v.polls && v.empty <= v.success).slice(-2100),
  };
}

function mergeBucket(history: History, item: Bucket) {
  const last = history.buckets.find(b => b.at === item.at && b.station === item.station && b.route === item.route);
  if (!last) history.buckets.push({...item});
  else {
    last.polls += item.polls;
    last.success += item.success;
    last.empty += item.empty;
    last.upstreamChecks += item.upstreamChecks;
  }
}

function stored(now: number): History {
  const raw = localStorage.getItem(DIAGNOSTIC_KEY);
  if (!raw) return empty();
  try {
    const data = JSON.parse(raw);
    return bounded(data, now);
  } catch { return empty(); }
}

export function period(at: number) {
  const hour = (new Date(at).getUTCHours() + 8) % 24;
  return hour < 6 ? "00–06" : hour < 10 ? "06–10" : hour < 16 ? "10–16" : hour < 20 ? "16–20" : "20–24";
}
export const periods = ["00–06", "06–10", "10–16", "16–20", "20–24"];

// Count actual completed source queries once. Rendering every second, a
// neighbour check or a repeated UI action must not manufacture a new arrival.
export class Diagnostics {
  private pending: History = empty();
  private lastFlush = 0;
  private lastKind = new Map<string, string>();
  private lastEvent = new Map<string, number>();
  private previous = new Map<string, string | null>();
  private generation = 0;
  volatile = false;

  private marker?: string | null;
  private sync() {
    try {
      const current = localStorage.getItem(RESET_KEY);
      if (this.marker !== undefined && this.marker !== current) this.reset();
      this.marker = current;
    } catch { this.volatile = true; }
  }
  token() { this.sync(); return this.generation; }

  private add(incident: Incident) {
    const id = incident.station + "/" + incident.source + "/" + incident.kind;
    const last = this.lastEvent.get(id);
    if (last != null && incident.at >= last && incident.at - last < 45_000) return;
    this.lastEvent.set(id, incident.at);
    this.pending.events = [...this.pending.events, incident].slice(-LIMIT);
  }

  poll(station: string, source: RouteSource, at: number, result?: Snapshot, reused = false) {
    if (source.local) return;
    this.sync();
    const route = source.displayRoute;
    const id = station + "/" + source.key;
    const first = result?.entries.find(e => Date.parse(e.eta ?? "") >= at)?.eta ?? null;
    const available = !!result && result.availability !== "missing";
    mergeBucket(this.pending, { station, route, at: Math.floor(at / HOUR) * HOUR,
      polls: 1, success: +available, empty: +(available && !first), upstreamChecks: 0 });
    if (reused) { this.maybeFlush(at); return; }
    const kind = !available || result?.checkReason === "outage" ? "outage" : result?.disruption;
    const event = { station, route, source: source.key, at, before: this.previous.get(id), after: result?.primaryFirst === undefined ? first : result.primaryFirst };
    if (kind && kind !== this.lastKind.get(id)) this.add({ ...event, kind });
    this.lastKind.set(id, kind ?? "");
    if (result?.check === "used" && first && !result.cancellation && result.primaryFirst !== first) {
      this.add({ ...event, kind: "recovered", before: result.primaryFirst, after: first });
    }
    this.previous.set(id, first);
    this.maybeFlush(at);
  }

  // A browser offline transition is an incident, not a completed API poll.
  offline(station: string, source: RouteSource, at: number) {
    if (source.local) return;
    this.sync();
    this.add({ station, source: source.key, route: source.displayRoute, at, kind: "outage" });
    this.lastKind.set(station + "/" + source.key, "outage");
  }

  neighbour(station: string, source: RouteSource, evidence: UpstreamEvidence) {
    if (source.local) return;
    this.sync();
    const { at } = evidence;
    const route = source.displayRoute;
    mergeBucket(this.pending, { station, route, at: Math.floor(at / HOUR) * HOUR,
      polls: 0, success: 0, empty: 0, upstreamChecks: 1 });
    if (evidence.status === "consistent") {
      this.add({ station, route, source: source.key, at, kind: "upstream", upstream: evidence });
    }
    this.maybeFlush(at);
  }

  private maybeFlush(now: number) {
    if (now - this.lastFlush >= 60_000 || now < this.lastFlush) this.read(now);
  }

  // Merge deltas instead of overwriting another tab's history. No raw API
  // payloads, device IDs, GPS or uploads. Keep bounded RAM if storage fails.
  read(now: number): History {
    this.sync();
    this.lastFlush = now;
    this.pending = bounded(this.pending, now);
    let data = empty();
    try {
      data = stored(now);
      for (const b of this.pending.buckets) mergeBucket(data, b);
      data.events.push(...this.pending.events);
      data = bounded(data, now);
      if (data.buckets.length || data.events.length) localStorage.setItem(DIAGNOSTIC_KEY, JSON.stringify(data));
      else localStorage.removeItem(DIAGNOSTIC_KEY);
      this.pending = empty();
      this.volatile = false;
    } catch {
      this.volatile = true;
      if (!data.buckets.length && !data.events.length) data = bounded(this.pending, now);
    }
    return data;
  }

  private reset() {
    this.generation++;
    this.pending = empty();
    this.previous.clear();
    this.lastKind.clear();
    this.lastEvent.clear();
    this.lastFlush = 0;
  }

  clear() {
    this.reset();
    try {
      // Only a revision counter remains, without timestamps or event data.
      const count = Number(localStorage.getItem(RESET_KEY)) || 0;
      const next = String(count >= Number.MAX_SAFE_INTEGER ? 1 : count + 1);
      localStorage.removeItem(DIAGNOSTIC_KEY);
      localStorage.setItem(RESET_KEY, next);
      this.marker = next;
      return true;
    } catch { return false; }
  }
}

export const diagnostics = new Diagnostics();

// Use a pre-arrival snapshot ~1 minute before the observer's tap. Skip
// uncertain matches, so simultaneous services do not get cherry-picked.
export function forecastAtOneMinute(report: Report) {
  if (report.observation !== "shown") return undefined;
  const samples = new Map<string, Report["samples"][number]>();
  const distance = (at: number) => Math.abs(report.at - at - 60_000);
  for (const point of report.samples) {
    if (!point || !Number.isFinite(point.at) || distance(point.at) > 15_000) continue;
    const previous = samples.get(point.key);
    if (!previous || distance(previous.at) > distance(point.at)) samples.set(point.key, point);
  }
  const candidates: number[] = [];
  for (const point of samples.values()) {
    if (point.status === "error" || !Array.isArray(point.visible) || !Array.isArray(point.forecasts)) continue;
    for (const row of point.visible) {
      if (!row?.eta || row.unconfirmed ||
          !point.forecasts.some(f => f?.eta === row.eta && f.scheduled === false)) continue;
      const eta = Date.parse(row.eta);
      if (eta >= point.at && Math.abs(eta - report.at) <= 120_000) candidates.push(eta);
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function summarize(history: History, reports: Report[], station: string, route: string, slot?: string) {
  const matches = (x: Point) => x.station === station && x.route === route && (!slot || period(x.at) === slot);
  const rows = reports.filter(matches);
  const count = (type: Report["observation"]) => rows.filter(r => r.observation === type).length;
  const shown = count("shown"), missed = count("missed"), unseen = count("no-vehicle");
  const errors = rows.flatMap(report => {
    const eta = forecastAtOneMinute(report);
    return eta == null ? [] : [Math.abs(eta - report.at) / 1000];
  });
  const buckets = history.buckets.filter(matches);
  const total = (key: "polls" | "success" | "empty" | "upstreamChecks") =>
    buckets.reduce((n, b) => n + b[key], 0);
  const polls = total("polls"), success = total("success");
  const ratio = (x: number, n: number) => n ? x / n : null;
  return {
    shown, missed, unseen, missRate: ratio(missed, missed + shown), falseRate: ratio(unseen, unseen + shown),
    errorCount: errors.length, meanError: ratio(errors.reduce((a, b) => a + b, 0), errors.length),
    polls, success, availability: ratio(success, polls), empty: total("empty"),
    upstreamChecks: total("upstreamChecks"), events: history.events.filter(matches),
  };
}
