import { MAX_FEED_AGE, validDataTime, type Forecast } from "./ctb-api.ts";
import { NEAR_MS, cancelled, scheduled, type RouteSource, type Snapshot } from "./eta-board.ts";

type Point = { at: number; eta: number; stamp: number };
export interface UpstreamEvidence {
  stop: string;
  at: number;
  status: "sample" | "consistent" | "empty" | "error" | "repeated";
  eta?: number;
  stamp?: number;
}

function upstreamPoint(feed: Forecast, now: number): Point | undefined {
  if (feed.availability || now - feed.receivedAt > 30_000 ||
      (feed.generatedAt != null && now - feed.generatedAt >= MAX_FEED_AGE)) return undefined;
  const first = feed.entries.filter(e =>
    !scheduled(e) && !cancelled(e) && validDataTime(e, now) &&
    Date.parse(e.eta ?? "") >= now && Date.parse(e.eta ?? "") - now <= 300_000
  ).sort((a, b) => Date.parse(a.eta!) - Date.parse(b.eta!))[0];
  if (!first) return undefined;
  const stamp = first.data_timestamp ? Date.parse(first.data_timestamp) : feed.generatedAt;
  if (stamp == null || !Number.isFinite(stamp) || stamp > now + 5000) return undefined;
  return { at: now, eta: Date.parse(first.eta!), stamp };
}

// This path is deliberately outside poll()/boardView(). An upstream arrival
// cannot establish that a vehicle will reach the selected stop or at what time.
export class UpstreamTracker {
  private requests = new Map<string, number>();
  private points = new Map<string, Point>();
  private pending = new Set<string>();
  private epoch = 0;

  clear() {
    this.epoch++;
    this.requests.clear();
    this.points.clear();
    this.pending.clear();
  }

  async check(source: RouteSource, data: Snapshot, active: () => boolean,
              capture: (evidence: UpstreamEvidence) => void) {
    const { upstream, key } = source;
    if (!upstream || source.local || !active() || this.pending.has(key)) return;
    const now = Date.now();
    if (data.availability === "disabled" || data.cancellation ||
        data.entries.some(e => !scheduled(e) && Date.parse(e.eta!) >= now &&
          Date.parse(e.eta!) - now <= NEAR_MS)) {
      this.points.delete(key);
      return;
    }
    const last = this.requests.get(key);
    if (last != null && now >= last && now - last < 30_000) return;
    this.requests.set(key, now);
    this.pending.add(key);
    const epoch = this.epoch;
    const stop = upstream.stop;
    try {
      const feed = await upstream.fetchFn();
      if (this.epoch !== epoch || !active()) return;
      const at = Date.now();
      const point = upstreamPoint(feed, at);
      const older = this.points.get(key);
      if (!point) {
        this.points.delete(key);
        capture({ at, stop, status: "empty" });
        return;
      }
      if (older && point.stamp <= older.stamp) {
        capture({ ...point, stop, status: "repeated" });
        return;
      }
      const consistent = older && at - older.at >= 20_000 && at - older.at <= 100_000 &&
        Math.abs(point.eta - older.eta) <= 45_000 &&
        point.eta - at < older.eta - older.at;
      this.points.set(key, point);
      capture({ ...point, stop, status: consistent ? "consistent" : "sample" });
    } catch {
      if (this.epoch === epoch && active()) {
        this.points.delete(key);
        capture({ at: Date.now(), stop, status: "error" });
      }
    } finally {
      if (this.epoch === epoch) this.pending.delete(key);
    }
  }
}
