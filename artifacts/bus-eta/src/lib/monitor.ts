import { poll, type RouteSource, type Snapshot } from "./eta-board.ts";
import { diagnostics } from "./diagnostics.ts";
import { RefreshClock } from "./refresh.ts";
import { UpstreamTracker } from "./upstream.ts";

// One clock per station, one observer for the mounted board. The only path
// back to the timetable is the selected stop's original poll result.
export const upstreamTracker = new UpstreamTracker();

export class Monitor {
  clock = new RefreshClock();
  active = true;
  private serial = new Map<string, number>();

  async query(station: string, source: RouteSource, previous?: Snapshot) {
    const generation = diagnostics.token();
    const serial = (this.serial.get(source.key) ?? 0) + 1;
    this.serial.set(source.key, serial);
    const active = () => this.active && this.serial.get(source.key) === serial &&
      generation === diagnostics.token() && document.visibilityState === "visible" && navigator.onLine;
    this.clock.start(source, Date.now());
    let result: Snapshot;
    try {
      result = await poll(source, previous);
    } catch (error) {
      if (active()) diagnostics.poll(station, source, Date.now());
      throw error;
    }
    // A rapid Sync can reuse the exact prior snapshot without refreshing it.
    // Exclude that shortcut from both sides of the response-rate fraction.
    if (!source.local && active() && result !== previous) {
      diagnostics.poll(station, source, Date.now(), result);
      void upstreamTracker.check(source, result, active,
        event => diagnostics.neighbour(station, source, event));
    }
    return result;
  }
}
