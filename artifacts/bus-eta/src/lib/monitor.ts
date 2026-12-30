import { canExpedite, poll, type RouteSource, type Snapshot } from "./eta-board.ts";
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

  private triggers = new Map<string, number>();

  async query(station: string, source: RouteSource, previous?: Snapshot, ui?: {
    publish: (snapshot: Snapshot) => void;
    refetch: () => void;
  }) {
    const generation = diagnostics.token();
    const serial = (this.serial.get(source.key) ?? 0) + 1;
    this.serial.set(source.key, serial);
    const active = () => this.active && this.serial.get(source.key) === serial &&
      generation === diagnostics.token() && document.visibilityState === "visible" && navigator.onLine;
    this.clock.start(source, Date.now());
    let result: Snapshot;
    try {
      const triggered = this.triggers.get(source.key);
      this.triggers.delete(source.key);
      const upstream = triggered != null && Date.now() >= triggered && Date.now() - triggered < 5000;
      result = await poll(source, previous, {
        upstream,
        publish: data => { if (ui && active()) ui.publish(data); },
      });
      if (upstream) result = { ...result, extraAt: triggered };
    } catch (error) {
      if (active()) diagnostics.poll(station, source, Date.now());
      throw error;
    }
    // A rapid Sync can reuse the exact prior snapshot without refreshing it.
    // Exclude that shortcut from both sides of the response-rate fraction.
    if (!source.local && active() && result !== previous) {
      diagnostics.poll(station, source, Date.now(), result);
      if (!result.decision?.trigger) void upstreamTracker.check(source, result, active, event => {
        diagnostics.neighbour(station, source, event);
        if (ui && active() && event.status === "consistent" && canExpedite(source, result, event.at)) {
          // The only information sent back to poll is a one-shot trigger.
          // React Query serializes the selected station's own fetch as usual.
          this.triggers.set(source.key, event.at);
          ui.refetch();
        }
      });
    }
    return result;
  }
}
