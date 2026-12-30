import { cadence, type RouteSource, type Snapshot } from "./eta-board.ts";

// Group by network request. Every minibus at this station shares one stop
// response, even when only one route is close. Route checks keep their cooldown.
export class RefreshClock {
  private starts = new Map<string, number>();

  start(source: RouteSource, at: number) {
    this.starts.set(this.group(source), at);
  }

  private group(source: RouteSource) {
    return source.type === "minibus" ? "minibus" : source.key;
  }

  due(sources: RouteSource[], state: (key: string) => { data?: Snapshot; failed: boolean },
      at: number, visible: boolean, online: boolean) {
    const intervals = new Map<string, number>();
    if (!visible) return new Set<string>();
    for (const source of sources) {
      const group = this.group(source);
      const {data, failed} = state(source.key);
      intervals.set(group, Math.min(intervals.get(group) ?? Infinity, cadence(data, at, failed)));
    }
    const keys = new Set<string>();
    for (const source of sources) {
      if (!online && !source.local) continue;
      const group = this.group(source);
      const start = this.starts.get(group);
      // A foreground interval may fire a few milliseconds before query startup.
      if (start == null || start > at || at - start >= intervals.get(group)! - 100) keys.add(source.key);
    }
    return keys;
  }
}
