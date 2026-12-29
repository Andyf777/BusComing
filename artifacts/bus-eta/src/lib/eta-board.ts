import {
  MAX_FEED_AGE, validDataTime, type EtaEntry, type Forecast,
} from "./ctb-api.ts";

export const REFRESH_MS = 15_000;
const STALE_MS = REFRESH_MS * 2;
const CHECK_INTERVAL = 45_000;
// A failed React Query fetch has no new snapshot. Remember its attempt
// independently for the lifetime of this configured source.
const failedChecks = new WeakMap<RouteSource, number>();
const NEAR_MS = 180_000;
const HOLD_MS = 60_000;
const AFTER_ETA_MS = 30_000;

export interface RouteSource {
  key: string;
  displayRoute: string;
  type: "bus" | "minibus";
  fetchFn: () => Promise<Forecast>;
  checkFn?: () => Promise<Forecast>;
  local?: boolean;
}
export type RouteStatus = "ready" | "loading" | "unavailable" | "error" | "partial";
export type Row = EtaEntry & Pick<RouteSource, "displayRoute" | "type"> & {
  source: string;
  unconfirmed: boolean;
};
type Observation = { entry: EtaEntry; seenAt: number };
export interface Snapshot extends Forecast {
  held?: Observation;
  checkedAt?: number;
  check?: "used" | "empty" | "ignored" | "failed";
  checkReason?: "outage" | "missing" | "gap" | "scheduled";
  primaryFirst?: string | null;
}
export interface SourceQuery {
  data?: Snapshot;
  isPending: boolean;
  isError: boolean;
}

const etaMs = (entry: EtaEntry) => Date.parse(entry.eta ?? "");
const observedAt = (feed: Forecast) => Math.min(feed.receivedAt, feed.generatedAt ?? Infinity);
const cancelled = (e: EtaEntry) => /取消|暫停服務|尾班車已過|服務已結束|cancelled|canceled|suspended|last bus has departed/i.test(
  `${e.rmk_tc} ${e.rmk_en}`,
);
export const scheduled = (e: EtaEntry) =>
  e.co !== "SHUTTLE" && /原定班次|未開出|預定班次|scheduled/i.test(`${e.rmk_tc} ${e.rmk_en}`);

function normalize(feed: Forecast): Forecast {
  const seen = new Set<string>();
  const entries = feed.entries.filter(e => {
    if (cancelled(e) || !Number.isFinite(etaMs(e)) || !validDataTime(e, feed.receivedAt)) return false;
    // Only collapse a repeated record within this exact source and poll.
    const key = [e.co, e.route, e.stop, e.dir, e.seq, e.eta_seq, etaMs(e), e.dest_tc].join("/");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => etaMs(a) - etaMs(b));
  return { ...feed, entries };
}

function eligible(observation: Observation, now: number) {
  const { entry, seenAt } = observation;
  const eta = etaMs(entry);
  return now >= seenAt && now - seenAt < HOLD_MS &&
    eta >= seenAt && eta - seenAt <= NEAR_MS && now < eta + AFTER_ETA_MS &&
    !scheduled(entry) && validDataTime(entry, now);
}

function nearObservation(previous: Snapshot, now: number): Observation | undefined {
  if (previous.held && eligible(previous.held, now)) return previous.held;
  const seenAt = observedAt(previous);
  const first = previous.entries.find(e => etaMs(e) >= now && validDataTime(e, now));
  if (first && eligible({ entry: first, seenAt }, now)) return { entry: first, seenAt };
  // A bus due between polls can still be at the stop. Never resurrect an
  // expired slot that was already past when we first received it.
  const elapsed = previous.entries.find(e => etaMs(e) >= previous.receivedAt && etaMs(e) < now &&
    eligible({ entry: e, seenAt }, now));
  return elapsed ? { entry: elapsed, seenAt } : undefined;
}

// eta_seq describes order, never identity. Only retain a near-term observation
// when it disappears or jumps to a distinctly later departure.
function missingFirst(previous: Snapshot | undefined, next: Forecast, now: number) {
  if (!previous || next.availability === "disabled" || next.entries.some(cancelled)) return;
  const old = nearObservation(previous, now);
  if (!old) return;
  const replacement = normalize(next).entries.find(e => etaMs(e) >= now);
  if (!replacement || etaMs(replacement) - etaMs(old.entry) > 90_000) return old;
  return undefined;
}

function checkReason(raw: Forecast, feed: Forecast, previous: Snapshot | undefined, now: number) {
  if (raw.availability === "disabled" || raw.entries.some(cancelled)) return;
  const future = feed.entries.filter(e => etaMs(e) >= now);
  const last = previous?.entries.find(e => etaMs(e) >= now && validDataTime(e, now));
  // A lost first slot warrants checking even when too distant to retain.
  if (missingFirst(previous, raw, now) || (previous && last && future.length &&
      now - previous.receivedAt < STALE_MS && etaMs(future[0]) - etaMs(last) > 90_000)) return "gap";
  if (!future.length) return "missing";
  if (future.every(scheduled)) return "scheduled";
  return undefined;
}

// Choose one complete, matching, fresh response. Never union both views of
// the same GMB feed or infer an extra service from ETA order alone.
export async function poll(source: RouteSource, previous?: Snapshot): Promise<Snapshot> {
  if (source.local) return source.fetchFn();
  let primary: Forecast | undefined;
  try {
    primary = await source.fetchFn();
  } catch (error) {
    if (!source.checkFn) throw error;
  }

  const now = Date.now();
  const feed = primary && normalize(primary);
  const reason = !source.checkFn ? undefined
    : primary && feed ? checkReason(primary, feed, previous, now) : "outage";
  let selected = primary;
  let checkedAt = previous?.checkedAt;
  let check: Snapshot["check"];
  // When the alternate view supplied a missing prediction, keep checking it
  // on subsequent normal polls until the stop feed catches up.
  const recovered = previous?.via === "route-stop"
    ? previous.entries.find(e => etaMs(e) >= now && !scheduled(e)) : undefined;
  const failedAt = failedChecks.get(source);
  const coolingDown = failedAt != null && now >= failedAt && now - failedAt < CHECK_INTERVAL;
  const sinceCheck = checkedAt == null ? Infinity : now - checkedAt;
  // A second Sync within this polling interval must not replace a recent
  // recovery with the same incomplete stop view, or renew the observation.
  const current = feed?.entries.find(e => etaMs(e) >= now);
  if (primary && previous && reason && recovered && sinceCheck >= 0 && sinceCheck < REFRESH_MS &&
      now - previous.receivedAt < REFRESH_MS && (!current || etaMs(current) > etaMs(recovered))) {
    return previous;
  }

  const due = sinceCheck < 0 || sinceCheck >= (recovered ? REFRESH_MS : CHECK_INTERVAL);
  const newGap = reason === "gap" && !previous?.held && previous?.checkReason !== "gap";
  if (source.checkFn && reason && !coolingDown && (due || newGap)) {
    checkedAt = now;
    try {
      const raw = await source.checkFn();
      const alt = normalize(raw);
      failedChecks.delete(source);
      const first = current;
      const other = alt.entries.find(e => etaMs(e) >= now);
      const older = primary?.generatedAt != null && alt.generatedAt != null &&
        alt.generatedAt < primary.generatedAt;
      if (!older && (alt.availability === "disabled" || raw.entries.some(cancelled) ||
          (other && (!first || etaMs(other) < etaMs(first) ||
            (scheduled(first) && !scheduled(other) && etaMs(other) === etaMs(first)))))) {
        selected = raw;
        check = "used";
      } else {
        check = other || older ? "ignored" : "empty";
        if (!primary && alt.availability !== "missing") selected = raw;
      }
    } catch {
      failedChecks.set(source, now);
      check = "failed";
    }
  }
  if (!selected) {
    if (check) failedChecks.set(source, now);
    throw new Error("ETA source unavailable");
  }
  if (previous?.generatedAt != null && selected.generatedAt != null &&
      selected.generatedAt < previous.generatedAt && previous.generatedAt <= now &&
      now - previous.generatedAt < MAX_FEED_AGE) {
    throw new Error("Out-of-order response");
  }
  return {
    ...normalize(selected),
    checkedAt, check, checkReason: reason, primaryFirst: feed?.entries[0]?.eta,
    held: missingFirst(previous, selected, Date.now()),
  };
}

export function sourceView(source: RouteSource, query: SourceQuery, now: number) {
  const { data } = query;
  const rows: Row[] = [];
  function add(entry: EtaEntry, unconfirmed = false) {
    rows.push({ ...entry, source: source.key, type: source.type, displayRoute: source.displayRoute, unconfirmed });
  }
  const stale = data && !source.local && (
    now - data.receivedAt >= STALE_MS || now - observedAt(data) >= MAX_FEED_AGE ||
    data.receivedAt > now + 1000 || (data.entries.length > 0 && data.entries.every(e => !validDataTime(e, now)))
  );
  const failed = query.isError || stale;
  if (data) {
    if (failed && !source.local) {
      const candidate = nearObservation(data, now);
      if (candidate) add(candidate.entry, true);
    } else if (!failed) {
      if (data.held && eligible(data.held, now)) add(data.held.entry, true);
      data.entries.forEach(entry => {
        if (etaMs(entry) >= now && (source.local || validDataTime(entry, now))) add(entry);
        else if (!source.local && !rows.length && etaMs(entry) >= data.receivedAt &&
          eligible({ entry, seenAt: observedAt(data) }, now)) add(entry, true);
      });
    }
  }
  const status: RouteStatus = failed ? "error" : query.isPending ? "loading" :
    rows.some(row => row.unconfirmed) || data?.checkReason === "outage" ? "partial" :
    rows.length ? "ready" : "unavailable";
  return { source, status, rows, data };
}

export function boardView(sources: RouteSource[], queries: SourceQuery[], now: number) {
  const views = sources.map((source, i) => sourceView(source, queries[i], now));
  const remote = views.filter(v => !v.source.local);
  const rows = views.flatMap(v => v.rows).sort((a, b) => etaMs(a) - etaMs(b));
  const lastUpdatedAt = Math.min(...remote.map(v => v.data?.receivedAt ?? 0));
  const loading = views.some(v => v.status === "loading");
  const error = remote.every(v => v.status === "error");
  const partial = remote.some(v => v.status === "error" || v.status === "partial");
  function routeStatus(label: string): RouteStatus {
    const statuses = views.filter(v => v.source.displayRoute === label).map(v => v.status);
    if (statuses.includes("error")) return "error";
    if (statuses.includes("partial")) return "partial";
    if (statuses.includes("loading")) return "loading";
    return statuses.includes("ready") ? "ready" : "unavailable";
  }
  return { views, rows, lastUpdatedAt, loading, error, partial, routeStatus };
}
