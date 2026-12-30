import {
  MAX_FEED_AGE, validDataTime, type EtaEntry, type Forecast,
} from "./ctb-api.ts";

export const REFRESH_MS = 15_000;
const STALE_MS = REFRESH_MS * 2;
const CHECK_INTERVAL = 45_000;
// A failed React Query fetch has no new snapshot. Remember its attempt
// independently for the lifetime of this configured source.
const failedChecks = new WeakMap<RouteSource, number>();
export const FAST_MS = 10_000;
export const NEAR_MS = 180_000;
const HOLD_MS = 60_000;
const AFTER_ETA_MS = 30_000;
const ZERO_GRACE_MS = 10_000;

export interface RouteSource {
  key: string;
  displayRoute: string;
  type: "bus" | "minibus";
  fetchFn: () => Promise<Forecast>;
  checkFn?: () => Promise<Forecast>;
  directCheck?: boolean;
  upstream?: { stop: string; fetchFn: () => Promise<Forecast> };
  local?: boolean;
}
export type RouteStatus = "ready" | "loading" | "unavailable" | "error" | "partial";
export type Row = EtaEntry & Pick<RouteSource, "displayRoute" | "type"> & {
  source: string;
  unconfirmed: boolean;
};
type Observation = { entry: EtaEntry; seenAt: number; followers?: number[] };
export interface Snapshot extends Forecast {
  held?: Observation;
  companion?: Observation;
  extraAt?: number;
  decision?: {
    primary?: ReturnType<typeof evidence>;
    alternate?: ReturnType<typeof evidence>;
    elapsedMs: number;
    selection: string;
    signal?: Forecast["via"];
    trigger?: "scheduleShift" | "upstream";
  };
  checkedAt?: number;
  check?: "used" | "empty" | "ignored" | "failed";
  checkReason?: "outage" | "missing" | "gap" | "scheduled";
  primaryFirst?: string | null;
  disruption?: "disappeared" | "jump" | "scheduleShift";
  cancellation?: boolean;
}
export interface SourceQuery {
  data?: Snapshot;
  isPending: boolean;
  isError: boolean;
}

const etaMs = (entry: EtaEntry) => Date.parse(entry.eta ?? "");
const observedAt = (feed: Forecast) => Math.min(feed.receivedAt, feed.generatedAt ?? Infinity);
const stopped = (e: EtaEntry) => /暫停服務|尾班車已過|服務已結束|suspended|last bus has departed|service ended/i.test(
  `${e.rmk_tc} ${e.rmk_en}`,
);
export const cancelled = (e: EtaEntry) => stopped(e) || /取消|cancelled|canceled/i.test(`${e.rmk_tc} ${e.rmk_en}`);
const halted = (f: Forecast) => f.availability === "disabled" || f.entries.some(stopped);

// A route-wide stop and a cancelled departure have different scope. There is
// no stable vehicle ID. Never treat an ordinal as one, including after a gap.
// Keep the provider's separate same-time slots intact. A veto only applies
// across two different views, where ordinals are not comparable.
function validControls(feed: Forecast): Forecast {
  const entries = feed.entries.filter(e => !cancelled(e) || validDataTime(e, feed.receivedAt));
  // Resolve contradictory duplicates only within this single response.
  return { ...feed, entries: entries.filter(e => cancelled(e) || !entries.some(control =>
    cancelled(control) && control.eta_seq === e.eta_seq && etaMs(control) === etaMs(e))) };
}
function applyVetoes(local: Forecast, remote: Forecast): Forecast {
  const vetoes = remote.entries.filter(cancelled);
  const entries = local.entries.filter(e => cancelled(e) || !vetoes.some(v =>
    (etaMs(v) === etaMs(e) || (e.co === "GMB" && e.diff === 0 && etaMs(e) < local.receivedAt &&
      (!Number.isFinite(etaMs(v)) || Math.abs(etaMs(v) - etaMs(e)) <= 10_000))) &&
    !remote.entries.some(other => !cancelled(other) &&
      etaMs(other) === etaMs(e) && validDataTime(other, remote.receivedAt))));
  return { ...local, entries: [...entries, ...vetoes] };
}
function cancelsOld(feed: Forecast, entry: EtaEntry) {
  return feed.entries.some(e => cancelled(e) &&
    (!Number.isFinite(etaMs(e)) || Math.abs(etaMs(e) - etaMs(entry)) <= 10_000));
}

export const scheduled = (e: EtaEntry) =>
  e.co !== "SHUTTLE" && /原定班次|未開出|預定班次|scheduled/i.test(`${e.rmk_tc} ${e.rmk_en}`);

function normalize(feed: Forecast): Forecast {
  if (halted(feed)) return { ...feed, entries: [], availability: "disabled" };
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

// A zero-minute GMB estimate may already be just past by the time the
// response arrives. Keep it as pending only, with the original ETA deadline.
// Never promote a timetable, a stale response or an inferred neighbour ETA.
function lateZero(feed: Forecast, now: number): Observation | undefined {
  const { generatedAt, receivedAt } = feed;
  const corrected = receivedAt + (feed.clock?.correction ?? 0);
  if (generatedAt == null || generatedAt > corrected + 1000 ||
      corrected - generatedAt > ZERO_GRACE_MS || feed.availability) return;
  const entry = feed.entries.find(e => e.co === "GMB" && e.diff === 0 &&
    !scheduled(e) && etaMs(e) < receivedAt && corrected - etaMs(e) <= ZERO_GRACE_MS);
  if (!entry) return;
  const observation = { entry, seenAt: Math.min(generatedAt, etaMs(entry)) };
  return eligible(observation, now) ? observation : undefined;
}

// Preserve the first deadline for a repeated late zero, but do not let
// a former future prediction mask a freshly reported zero-minute arrival.
function pending(previous: Snapshot | undefined, raw: Forecast, feed: Forecast, now: number, signal?: Observation) {
  if (halted(raw)) return;
  const zero = lateZero(feed, now) ?? signal;
  if (!zero) return missingFirst(previous, raw, now);
  const old = previous?.held;
  if (old && old.entry.diff === 0 && etaMs(old.entry) < previous.receivedAt &&
      eligible(old, now) && !cancelsOld(raw, old.entry)) return old;
  return zero;
}

// When only a timetable was reported, retain evidence if the next scheduled
// slot becomes first well before the original time. This is not a vehicle sighting.
function scheduleShift(previous: Snapshot | undefined, feed: Forecast, now: number) {
  if (!previous || now < previous.receivedAt || now - previous.receivedAt >= HOLD_MS ||
      feed.availability || previous.held || previous.cancellation ||
      !previous.entries.every(scheduled) || !feed.entries.every(scheduled)) return;
  const [first, second] = previous.entries;
  const [next] = feed.entries;
  if (first?.co === "GMB" && second && next && etaMs(first) - now > 90_000 &&
      etaMs(next) - etaMs(first) > 90_000 &&
      Math.abs(etaMs(second) - etaMs(next)) <= 10_000) return "scheduleShift" as const;
  return undefined;
}

function nearObservation(previous: Snapshot, now: number): Observation | undefined {
  if (previous.held && eligible(previous.held, now)) return previous.held;
  const paired = previous.companion && eligible(previous.companion, now) ? previous.companion : undefined;
  const seenAt = observedAt(previous);
  const first = previous.entries.find(e => etaMs(e) >= previous.receivedAt && !scheduled(e) &&
    eligible({ entry: e, seenAt }, now));
  if (!first || (paired && etaMs(paired.entry) < etaMs(first))) return paired;
  const followers = previous.entries.filter(e => etaMs(e) - etaMs(first) >= 20_000 &&
    etaMs(e) - etaMs(first) <= 100_000 && validDataTime(e, now)).map(etaMs).slice(0, 5);
  if (paired) followers.push(etaMs(paired.entry));
  return { entry: first, seenAt, followers };
}

// A small change in one ETA could be traffic. For close services, require
// the replacement to align with a previously observed *different* time.
// Remember that time through repeat polls without renewing the held ETA.
function lostSlot(previous: Snapshot, old: EtaEntry, replacement?: EtaEntry) {
  if (!replacement) return true;
  const delta = etaMs(replacement) - etaMs(old);
  if (delta > 90_000) return true;
  const followers = previous.held?.entry === old && previous.held.followers
    ? previous.held.followers : previous.entries.map(etaMs).concat(previous.companion ? [etaMs(previous.companion.entry)] : []);
  return delta >= 20_000 && followers.some(time =>
    time - etaMs(old) >= 20_000 && Math.abs(time - etaMs(replacement)) <= 10_000);
}

function missingFirst(previous: Snapshot | undefined, next: Forecast, now: number) {
  if (!previous || halted(next)) return;
  const old = nearObservation(previous, now);
  if (!old || cancelsOld(next, old.entry)) return;
  const replacement = normalize(next).entries.find(e => etaMs(e) >= now);
  if (lostSlot(previous, old.entry, replacement)) return old;
  return undefined;
}

// Keep at most two separately observed slots. A later poll can corroborate a
// follower, but cannot create a second vehicle solely by moving a single ETA.
function companion(previous: Snapshot | undefined, front: Observation | undefined,
                   raw: Forecast, normalized: Forecast, now: number) {
  if (!previous || halted(raw)) return;
  const paired = previous.companion;
  const first = nearObservation(previous, now);
  if (!first) return;
  const anchor = front ?? first;
  const replacements = normalized.entries.filter(e => etaMs(e) >= now);
  const seenAt = observedAt(previous);
  const candidates = [
    ...(paired ? [paired] : []),
    ...previous.entries.filter(e => etaMs(e) >= previous.receivedAt && !scheduled(e))
      .map(entry => ({ entry, seenAt })),
  ];
  return candidates.find(o => {
    const eta = etaMs(o.entry);
    const separation = eta - etaMs(anchor.entry);
    if (separation < 20_000 || separation > 100_000 || !eligible(o, now) ||
        cancelsOld(raw, o.entry)) return false;
    if (o !== paired && !anchor.followers?.some(t => Math.abs(t - eta) <= 10_000)) return false;
    // If a new ETA could just be a revision of the follower, drop the hold.
    return !replacements.some(e => Math.abs(etaMs(e) - eta) <= 90_000 &&
      (front || Math.abs(etaMs(e) - etaMs(first.entry)) > 10_000));
  });
}

function evidence(raw: Forecast, duration: number) {
  const first = normalize(raw).entries[0];
  const zero = raw.entries.find(e => e.co === "GMB" && e.diff === 0 && Number.isFinite(etaMs(e)));
  return {
    via: raw.via, generatedAt: raw.generatedAt, receivedAt: raw.receivedAt,
    ms: Math.max(0, duration), clock: raw.clock, availability: raw.availability,
    first: first?.eta ?? null, scheduled: first && scheduled(first), zero: zero?.eta,
    cancelled: raw.entries.some(cancelled), pendingZero: !!lateZero(normalize(raw), raw.receivedAt),
  };
}

function olderThanPrevious(previous: Snapshot | undefined, selected: Forecast, now: number) {
  return previous?.generatedAt != null && selected.generatedAt != null &&
    selected.generatedAt < previous.generatedAt && previous.generatedAt <= now &&
    now - previous.generatedAt < MAX_FEED_AGE;
}

export function canExpedite(source: RouteSource, data: Snapshot, at: number) {
  const failed = failedChecks.get(source);
  return !data.cancellation && data.availability !== "disabled" &&
    (failed == null || at < failed || at - failed >= CHECK_INTERVAL) &&
    (data.extraAt == null || at < data.extraAt || at - data.extraAt >= CHECK_INTERVAL);
}

function disruption(previous: Snapshot | undefined, raw: Forecast, feed: Forecast, now: number) {
  if (!previous || halted(raw) || now - previous.receivedAt >= STALE_MS) return;
  const front = nearObservation(previous, now)?.entry ??
    previous.entries.find(e => etaMs(e) >= now && validDataTime(e, now) && !scheduled(e));
  if (!front || cancelsOld(raw, front)) return;
  const first = feed.entries.find(e => etaMs(e) >= now && !scheduled(e));
  if (!first || (lostSlot(previous, front, first) &&
      previous.entries.some(e => e !== front && Math.abs(etaMs(first) - etaMs(e)) <= 10_000))) return "disappeared" as const;
  if (first && Math.abs(etaMs(first) - etaMs(front)) > 90_000) return "jump" as const;
  return undefined;
}

function checkReason(raw: Forecast, feed: Forecast, previous: Snapshot | undefined, now: number) {
  if (halted(raw)) return;
  const first = feed.entries.find(e => etaMs(e) >= now);
  if (missingFirst(previous, raw, now) || disruption(previous, raw, feed, now)) return "gap";
  if (!first) return raw.entries.some(cancelled) ? undefined : "missing";
  if (scheduled(first)) return "scheduled";
  return undefined;
}

function canCompare(primary: Forecast | undefined, alt: Forecast) {
  return primary?.generatedAt == null || alt.generatedAt == null || alt.generatedAt >= primary.generatedAt;
}

function preferAlternative(entries: EtaEntry[], other: EtaEntry) {
  const first = entries[0];
  if (!first) return true;
  const live = entries.find(e => !scheduled(e));
  if (live && (scheduled(other) || etaMs(live) < etaMs(other))) return false;
  const t1 = Date.parse(first.data_timestamp), t2 = Date.parse(other.data_timestamp);
  if (Number.isFinite(t1) && Number.isFinite(t2) && t2 < t1) return false;
  if (scheduled(first) !== scheduled(other)) return !scheduled(other);
  return etaMs(other) < etaMs(first);
}

function preferCheck(base: Forecast | undefined, alt: Forecast, now: number) {
  const current = base?.entries.filter(e => etaMs(e) >= now) ?? [];
  const checked = alt.entries.filter(e => etaMs(e) >= now);
  const primaryZero = base && lateZero(base, now);
  const checkedZero = lateZero(alt, now);
  if (checkedZero && (!primaryZero || checked.length > current.length)) {
    // Preserve multiplicity, even for equal times. Never splice two views.
    const remaining = checked.slice();
    const covers = current.every(e => {
      const i = remaining.findIndex(r => etaMs(e) === etaMs(r) && (scheduled(e) || !scheduled(r)));
      if (i < 0) return false;
      remaining.splice(i, 1);
      return true;
    });
    if (covers) return true;
  }
  const other = checked[0];
  if (!other || (primaryZero && !checkedZero && scheduled(other))) return false;
  return preferAlternative(current, other);
}

export function cadence(data: Snapshot | undefined, now: number, failed = false) {
  if (failed || !data || data.via === "timetable" || now - data.receivedAt >= STALE_MS ||
      now - observedAt(data) >= MAX_FEED_AGE || data.check === "failed") return REFRESH_MS;
  const near = data.entries.some(e => !scheduled(e) && validDataTime(e, now) &&
    etaMs(e) >= now && etaMs(e) - now <= NEAR_MS);
  return near || (data.held && eligible(data.held, now)) || (data.companion && eligible(data.companion, now)) ? FAST_MS : REFRESH_MS;
}

// Choose one complete, matching, fresh response. Never union both views of
// the same GMB feed or infer an extra service from ETA order alone.
export async function poll(source: RouteSource, previous?: Snapshot, options: {
  upstream?: boolean;
  publish?: (snapshot: Snapshot) => void;
} = {}): Promise<Snapshot> {
  if (source.local) return source.fetchFn();
  const startedAt = Date.now();
  let primary: Forecast | undefined;
  try {
    primary = validControls(await source.fetchFn());
  } catch (error) {
    if (!source.checkFn || source.directCheck) throw error;
  }

  const now = Date.now();
  const feed = primary && normalize(primary);
  const shift = primary && feed && !primary.entries.some(cancelled)
    ? scheduleShift(previous, feed, now) : undefined;
  const trigger = shift ?? (options.upstream && feed && !feed.entries.some(e => !scheduled(e) &&
    etaMs(e) >= now && etaMs(e) - now <= NEAR_MS) ? "upstream" as const : undefined);
  const reason = !source.checkFn || (source.directCheck && primary?.via === "direct") ? undefined
    : primary && feed ? checkReason(primary, feed, previous, now) ?? (trigger && !halted(primary) ? "gap" : undefined) : "outage";
  let selected = primary;
  let extraAt = previous?.extraAt;
  let signal: Observation | undefined;
  let alternate: ReturnType<typeof evidence> | undefined;
  let signalVia: Forecast["via"] | undefined;
  const main = primary && evidence(primary, now - startedAt);
  let selection = "primary";
  let checkedAt = previous?.checkedAt;
  let check: Snapshot["check"];
  // When the alternate view supplied a missing prediction, keep checking it
  // on subsequent normal polls until the stop feed catches up.
  const recovered = previous?.check === "used"
    ? previous.entries.find(e => etaMs(e) >= now && !scheduled(e)) : undefined;
  const interval = cadence(previous, now);
  const failedAt = failedChecks.get(source);
  const coolingDown = failedAt != null && now >= failedAt && now - failedAt < CHECK_INTERVAL;
  // Compare request starts, not response times. A faster second response
  // should not skip the next timed check or extend a recovered ETA.
  const sinceCheck = checkedAt == null ? Infinity : startedAt - checkedAt;
  // A second Sync within this polling interval must not replace a recent
  // recovery with the same incomplete stop view, or renew the observation.
  const current = feed?.entries.find(e => etaMs(e) >= now);
  if (primary && feed && !lateZero(feed, now) && previous && reason && recovered && sinceCheck >= 0 && sinceCheck < interval - 100 && !primary.entries.some(cancelled) &&
      now - previous.receivedAt < REFRESH_MS && (!current || scheduled(current) || etaMs(current) > etaMs(recovered))) {
    return previous;
  }

  const due = sinceCheck < 0 || sinceCheck >= (recovered ? interval - 100 : CHECK_INTERVAL);
  const newGap = !trigger && reason === "gap" && !previous?.held && previous?.checkReason !== "gap";
  const expedite = trigger && previous && primary && !primary.entries.some(cancelled) &&
    canExpedite(source, previous, now);
  function snapshot(raw: Forecast, at: number, stage: string): Snapshot {
    const normalized = normalize(raw);
    const held = pending(previous, raw, normalized, at, signal);
    const second = companion(previous, held, raw, normalized, at);
    return {
      ...normalized, held, companion: second, extraAt,
      disruption: (primary && feed ? disruption(previous, primary, feed, now) : undefined) ?? shift,
      cancellation: raw.entries.some(cancelled) || halted(raw),
      checkedAt, check, checkReason: reason, primaryFirst: current?.eta ?? null,
      decision: { primary: main, alternate, elapsedMs: Math.max(0, at - startedAt),
        selection: stage, signal: signalVia, trigger },
    };
  }
  if (source.checkFn && reason && !coolingDown && (due || newGap || expedite)) {
    checkedAt = startedAt;
    if (expedite) extraAt = now;
    const zero = feed && lateZero(feed, now);
    const improvesRecovery = !recovered || zero || (current && !scheduled(current) && etaMs(current) <= etaMs(recovered));
    if (primary && options.publish && !olderThanPrevious(previous, primary, now) &&
        (current || zero) && improvesRecovery) {
      options.publish(snapshot(primary, now, "checking"));
    }
    try {
      const raw = validControls(await source.checkFn());
      const at = Date.now();
      alternate = evidence(raw, at - now);
      failedChecks.delete(source);
      if (!canCompare(primary, raw) || olderThanPrevious(previous, raw, at)) {
        selection = "older-check";
        check = "ignored";
      } else {
        // Carry only explicit vetoes between responses. Do not merge ETAs.
        const alt = primary ? applyVetoes(raw, primary) : raw;
        const base = primary && applyVetoes(primary, raw);
        const normalizedAlt = normalize(alt);
        const normalizedBase = base && normalize(base);
        if (halted(alt) || preferCheck(normalizedBase, normalizedAlt, at)) {
          selection = halted(alt) ? "disabled" : "prefer-check";
          selected = alt;
          check = "used";
        } else {
          check = normalizedAlt.entries.some(e => etaMs(e) >= at) || lateZero(normalizedAlt, at) ? "ignored" : "empty";
          selected = base ?? (alt.availability !== "missing" ? alt : undefined);
          selection = check === "empty" ? "empty-check" : "prefer-primary";
        }
        // Only borrow a fresh, already elapsed, zero-minute indication.
        // The future list still belongs to exactly one response.
        const other = selected === alt ? normalizedBase : normalizedAlt;
        if (selected && other && !halted(selected) && !lateZero(normalize(selected), at) &&
            !olderThanPrevious(previous, other, at)) {
          const zero = lateZero(other, at);
          if (zero && !cancelsOld(selected, zero.entry) &&
              !normalize(selected).entries.some(e => etaMs(e) >= at &&
                etaMs(e) - etaMs(zero.entry) < 20_000)) {
            signal = zero;
            signalVia = other.via;
          }
        }
      }
    } catch {
      failedChecks.set(source, Date.now());
      selection = "check-failed";
      check = "failed";
    }
  } else if (reason) selection = coolingDown ? "backoff" : "rate-limited";
  if (!selected) {
    if (check) failedChecks.set(source, Date.now());
    throw new Error("ETA source unavailable");
  }
  if (olderThanPrevious(previous, selected, now)) throw new Error("Out-of-order response");
  return snapshot(selected, Date.now(), selection);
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
      if (data.companion && data.companion !== candidate && eligible(data.companion, now)) add(data.companion.entry, true);
    } else if (!failed) {
      if (data.held && eligible(data.held, now)) add(data.held.entry, true);
      data.entries.forEach(entry => {
        if (etaMs(entry) >= now && (source.local || (etaMs(entry) >= data.receivedAt && validDataTime(entry, now)))) add(entry);
        else if (!source.local && !rows.length && etaMs(entry) >= data.receivedAt &&
          eligible({ entry, seenAt: observedAt(data) }, now)) add(entry, true);
      });
      // A pending follower cannot suppress a lead whose ETA elapsed between polls.
      if (data.companion && eligible(data.companion, now)) add(data.companion.entry, true);
    }
  }
  const status: RouteStatus = failed ? "error" : query.isPending ? "loading" :
    rows.some(row => row.unconfirmed) || data?.checkReason === "outage" ? "partial" :
    rows.length ? "ready" : "unavailable";
  rows.sort((a, b) => etaMs(a) - etaMs(b));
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
