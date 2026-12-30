import { scheduled, type sourceView } from "./eta-board.ts";

const SAMPLE_WINDOW = 10 * 60_000;
const REPORT_WINDOW = 7 * 24 * 60 * 60_000;
const MAX_REPORTS = 20;
export const REPORT_KEY = "buscoming.v1.1.reports";

type View = ReturnType<typeof sourceView>;

export function sample(view: View, at: number) {
  const { data, status, source, rows } = view;
  return {
    at, through: at, key: source.key, status, decision: data?.decision,
    receivedAt: data?.receivedAt, generatedAt: data?.generatedAt,
    via: data?.via, availability: data?.availability,
    primaryFirst: data?.primaryFirst, check: data?.check, reason: data?.checkReason,
    checkedAt: data?.checkedAt, disruption: data?.disruption,
    forecasts: data?.entries.slice(0, 6).map(e => ({
      eta: e.eta, scheduled: scheduled(e), dataTime: e.data_timestamp, diff: e.diff,
    })),
    visible: rows.slice(0, 6).map(e => ({ eta: e.eta, unconfirmed: e.unconfirmed })),
  };
}

type Sample = ReturnType<typeof sample>;
export type ObservationType = "missed" | "shown" | "no-vehicle";
export interface Report {
  version?: string;
  station: string;
  route: string;
  at: number;
  observation: ObservationType;
  samples: Sample[];
}

// One in-memory ring per configured source. No continuous disk writes, GPS,
// raw responses, user identifiers or network reporting.
export class RecentSamples {
  private bySource = new Map<string, Sample[]>();
  private lastTick = new Map<string, number>();

  pause() { this.lastTick.clear(); }

  record(view: View, at: number) {
    if (view.source.local) return;
    const key = view.source.key;
    const history = this.bySource.get(key) ?? [];
    const last = history.at(-1);
    const tick = this.lastTick.get(key);
    this.lastTick.set(key, at);
    // Track actual foreground coverage. Never fill a background gap by
    // interpolation, even if both sides happen to show the same result.
    const continuous = tick != null && at >= tick && at - tick <= 2500;
    if (last && continuous) {
      const same = last.status === view.status && last.receivedAt === view.data?.receivedAt &&
        last.decision === view.data?.decision && last.visible.length === view.rows.length &&
        last.visible.every((row, i) => row.eta === view.rows[i].eta && row.unconfirmed === view.rows[i].unconfirmed);
      if (same && at - last.at < 15_000) { last.through = at; return; }
      last.through = at - 1;
    }
    if (last && at === last.at) history.pop();
    this.bySource.set(key, [...history.filter(s => at >= s.at && at - s.at <= SAMPLE_WINDOW),
      sample(view, at)].slice(-96));
  }

  capture(keys: string[], at: number) {
    return keys.flatMap(key => this.bySource.get(key) ?? [])
      .filter(s => at >= s.at && at - s.at <= SAMPLE_WINDOW)
      .map(s => this.lastTick.get(s.key) === s.through && at - s.through <= 1500
        ? { ...s, through: at } : { ...s })
      .sort((a, b) => a.at - b.at);
  }

  clear() {
    this.pause();
    this.bySource.clear();
  }
}

export const recentSamples = new RecentSamples();

export function readReports(now: number): Report[] {
  try {
    const saved = JSON.parse(localStorage.getItem(REPORT_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const current: Report[] = saved.filter(r => r && typeof r.at === "number" &&
      r.at <= now && now - r.at < REPORT_WINDOW && typeof r.route === "string" &&
      typeof r.station === "string" && Array.isArray(r.samples)).slice(-MAX_REPORTS);
    if (current.length !== saved.length) localStorage.setItem(REPORT_KEY, JSON.stringify(current));
    return current;
  } catch {
    return [];
  }
}

export function saveReport(report: Report): boolean {
  try {
    const reports = [...readReports(report.at), report].slice(-MAX_REPORTS);
    localStorage.setItem(REPORT_KEY, JSON.stringify(reports));
    return true;
  } catch {
    return false;
  }
}

export function clearReports(): boolean {
  try {
    localStorage.removeItem(REPORT_KEY);
    recentSamples.clear();
    return true;
  } catch {
    return false;
  }
}
