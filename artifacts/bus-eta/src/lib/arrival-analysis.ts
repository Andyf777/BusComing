import type { Report } from "./eta-log.ts";
import { STATIONS } from "./stations.ts";

export const VERSION = "1.5";
type State = "live" | "pending" | "scheduled" | "absent" | "ambiguous" | "unobserved";
const counters = () => ({ live: 0, pending: 0, scheduled: 0, absent: 0, ambiguous: 0, unobserved: 0 });

// No operator supplies a stable vehicle ID. Report a match only if one
// candidate was actually on screen within two minutes of the user's tap.
function classify(report: Report, keys: string[], seconds: number, matches: Set<string>): State {
  const target = report.at - seconds * 1000;
  const candidates: State[] = [];
  if (!keys.length) return "unobserved";
  for (const key of keys) {
    const point = [...report.samples].reverse().find(s => s?.key === key && Number.isFinite(s.at) &&
      Number.isFinite(s.through) && s.at <= target && target <= s.through);
    if (!point || point.status === "loading" || !Array.isArray(point.visible) ||
        !point.visible.every(row => row && typeof row.eta === "string" && Number.isFinite(Date.parse(row.eta)))) {
      return "unobserved";
    }
    for (const row of point.visible) {
      if (Math.abs(Date.parse(row.eta!) - report.at) > 120_000) continue;
      matches.add(key + "/" + Date.parse(row.eta!));
      if (row.unconfirmed) candidates.push("pending");
      else {
        const forecast = Array.isArray(point.forecasts) && point.forecasts.find(f => f?.eta === row.eta);
        if (!forecast) return "unobserved";
        candidates.push(forecast.scheduled ? "scheduled" : "live");
      }
    }
  }
  if (candidates.length > 1) return "ambiguous";
  return candidates[0] ?? "absent";
}

function windowStats(rows: Report[], keys: string[], seconds: number) {
  const arrivals = counters(), noVehicle = counters();
  const uses = new Map<string, number>();
  const classified = rows.map(report => {
    const matches = new Set<string>();
    const state = classify(report, keys, seconds, matches);
    for (const id of matches) uses.set(id, (uses.get(id) ?? 0) + 1);
    return { report, matches, state };
  });
  for (const {report, matches, state} of classified) {
    const counts = report.observation === "no-vehicle" ? noVehicle : arrivals;
    const reused = [...matches].some(id => uses.get(id)! > 1);
    counts[reused && state !== "unobserved" ? "ambiguous" : state]++;
  }
  const visible = (counts: ReturnType<typeof counters>) => counts.live + counts.pending + counts.scheduled;
  const shown = visible(arrivals), falseSignals = visible(noVehicle);
  const observed = shown + arrivals.absent;
  const ratio = (x: number, count: number) => count ? x / count : null;
  return {
    secondsBeforeTap: seconds, arrivals, noVehicle, observed,
    displayRate: ratio(shown, observed), liveRate: ratio(arrivals.live, observed),
    missRate: ratio(arrivals.absent, observed), falseSignals,
    checkedPredictions: shown + falseSignals, falseRate: ratio(falseSignals, shown + falseSignals),
  };
}

export function arrivalAnalysis(reports: Report[]) {
  return {
    method: "Device taps only. Within ±120 s of tap. Excludes gaps and ambiguous matches. Rates are fractions. Legacy samples without coverage are unobserved.",
    routes: STATIONS.flatMap(station => {
      const routes = station.routes.filter(s => !s.local);
      return [...new Set(routes.map(s => s.displayRoute))].flatMap(route => {
        const rows = reports.filter(r => r.route === route && r.station === station.id &&
          ["missed", "shown", "no-vehicle"].includes(r.observation));
        if (!rows.length) return [];
        const keys = routes.filter(s => s.displayRoute === route).map(s => s.key);
        return [{ station: station.id, route, reports: rows.length,
          taps: {
            shown: rows.filter(r => r.observation === "shown").length,
            missed: rows.filter(r => r.observation === "missed").length,
            noVehicle: rows.filter(r => r.observation === "no-vehicle").length,
          },
          windows: [60, 30, 0].map(seconds => windowStats(rows, keys, seconds)) }];
      });
    }),
  };
}
