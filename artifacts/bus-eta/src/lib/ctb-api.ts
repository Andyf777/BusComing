import { GmbClock } from "./gmb-clock.ts";
const gmbClock = new GmbClock();
const CTB_BASE = "/api/ctb";
const KMB_BASE = "/api/kmb";
const GMB_BASE = "/api/gmb";
const GMB_DIRECT_BASE = "https://data.etagmb.gov.hk";

export interface RouteStop {
  co: string;
  route: string;
  dir: string;
  seq: number;
  stop: string;
  data_timestamp: string;
}

export interface StopDetail {
  stop: string;
  name_en: string;
  name_tc: string;
  lat: string;
  long: string;
  data_timestamp: string;
}

// Normalised ETA entry — used by all operators
export interface EtaEntry {
  co: string;
  route: string;
  dir: string;
  seq?: number;
  stop?: string;
  dest_tc: string;
  dest_en: string;
  eta_seq: number;
  eta: string | null;
  diff?: number; // GMB minutes as reported, independent of the device clock
  rmk_tc: string;
  rmk_en: string;
  data_timestamp: string;
}

const CTB_DIRECT = "https://rt.data.gov.hk/v2/transport/citybus";
const KMB_DIRECT = "https://data.etabus.gov.hk/v1/transport/kmb";
export const REQUEST_MS = 7_000;
export const MAX_FEED_AGE = 90_000;
export const MAX_ENTRY_AGE = 120_000;

export interface Forecast {
  via: "direct" | "proxy" | "route-stop" | "stop-eta" | "route-proxy" | "timetable";
  clock?: ReturnType<GmbClock["measure"]>;
  receivedAt: number;
  generatedAt?: number;
  entries: EtaEntry[];
  availability?: "disabled" | "missing";
}

export interface GmbStop {
  stopId: number;
  routeId: number;
  destTc: string;
  destEn: string;
  routeSeq: number;
  stopSeq: number;
}

interface GmbRouteEta {
  route_id?: number; // implicit in /eta/route-stop/{routeId}/{stopId}
  route_seq: number;
  stop_seq: number;
  enabled: boolean;
  eta?: {
    eta_seq: number;
    diff?: number;
    timestamp: string;
    remarks_tc: string | null;
    remarks_en: string | null;
  }[];
}

type ResponseData<T> = { data: T; generated_timestamp?: string };

async function request<T>(url: string, onDate?: (date: number) => void, timeout = REQUEST_MS): Promise<ResponseData<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    onDate?.(Date.parse(response.headers.get("date") ?? ""));
    const body = await response.json();
    if (body?.data == null) throw new Error("Invalid response");
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function feed<T>(url: string, via: Forecast["via"], timeout = REQUEST_MS) {
  const start = Date.now();
  let serverTime: number | undefined;
  const { data, generated_timestamp } = await request<T[]>(url, date => { serverTime = date; }, timeout);
  if (!Array.isArray(data)) throw new Error("Invalid ETA list");
  const receivedAt = Date.now();
  const generatedAt = generated_timestamp == null ? undefined : Date.parse(generated_timestamp);
  if (generatedAt != null && (!Number.isFinite(generatedAt) ||
      receivedAt - generatedAt >= MAX_FEED_AGE || generatedAt > receivedAt + 60_000)) {
    throw new Error("Invalid or stale feed time");
  }
  const clock = via === "direct" && url.startsWith(GMB_DIRECT_BASE + "/eta/stop/")
    ? gmbClock.measure(start, receivedAt, generatedAt, serverTime) : undefined;
  return { data, receivedAt, generatedAt, via, clock };
}

export async function getRouteStops(company: string, route: string, dir: "inbound" | "outbound") {
  return (await request<RouteStop[]>(`${CTB_BASE}/route-stop/${company}/${route}/${dir}`)).data;
}

export async function getStopDetail(stopId: string) {
  return (await request<StopDetail>(`${CTB_BASE}/stop/${stopId}`)).data;
}

export function validDataTime(entry: EtaEntry, now: number): boolean {
  if (!entry.data_timestamp) return true;
  const time = Date.parse(entry.data_timestamp);
  return Number.isFinite(time) && now - time < MAX_ENTRY_AGE && time <= now + 60_000;
}

// Each request has one alternate path. Do not multiply these attempts with
// query-level retries when an operator is unavailable.
async function busForecast(company: string, stop: string, route: string, path: string,
                           direct: string, proxy: string, direction?: string,
                           check?: "direct" | "stop-eta"): Promise<Forecast> {
  async function read(base: string, via: "proxy" | "direct" | "stop-eta") {
    const { data, ...info } = await feed<EtaEntry & { service_type?: number }>(base + path, via);
    const entries = data.filter(e => e.co === company && e.route === route &&
      (!e.stop || e.stop === stop) && (!direction || e.dir === direction) &&
      (company !== "KMB" || e.service_type == null || Number(e.service_type) === 1));
    if (entries.some(e => e.eta) && !entries.some(e => e.eta &&
        Number.isFinite(Date.parse(e.eta)) && validDataTime(e, info.receivedAt))) {
      throw new Error("Stale or invalid bus predictions");
    }
    return { ...info, entries };
  }
  if (check) return read(direct, check);
  return read(proxy, "proxy").catch(() => read(direct, "direct"));
}

export function getCtbEta(company: string, stop: string, route: string, direction?: string, directOnly = false) {
  return busForecast(company, stop, route, `/eta/${company}/${stop}/${route}`, CTB_DIRECT, CTB_BASE, direction, directOnly ? "direct" : undefined);
}

export function getKmbEta(stop: string, route: string, direction: string) {
  return busForecast("KMB", stop, route, `/eta/${stop}/${route}/1`, KMB_DIRECT, KMB_BASE, direction);
}

// The all-routes stop feed is independent of the route-specific cache.
// Apply exactly the same operator, direction and service filters to both.
export function checkKmbStop(stop: string, route: string, direction: string) {
  return busForecast("KMB", stop, route, `/stop-eta/${stop}`, KMB_DIRECT, KMB_BASE, direction, "stop-eta");
}

// Only share in-flight stop queries. A slow route-specific check cannot hold up
// other routes at the stop, and neither success nor failure sticks across polls.
type GmbFeed = Awaited<ReturnType<typeof feed<GmbRouteEta>>>;
const stopRequests = new Map<number, Promise<GmbFeed>>();

function getGmbStop(stopId: number) {
  const existing = stopRequests.get(stopId);
  if (existing) return existing;
  const path = `/eta/stop/${stopId}`;
  const shared = feed<GmbRouteEta>(GMB_DIRECT_BASE + path, "direct")
    .catch(() => feed<GmbRouteEta>(GMB_BASE + path, "proxy"))
    .finally(() => stopRequests.delete(stopId));
  stopRequests.set(stopId, shared);
  return shared;
}

export async function getGmbForecast(
  target: Omit<GmbStop, "routeSeq" | "stopSeq"> & Partial<Pick<GmbStop, "routeSeq" | "stopSeq">>,
  checkRoute = false,
): Promise<Forecast> {
  const { stopId, routeId, destTc, destEn, routeSeq, stopSeq } = target;
  const path = `/eta/route-stop/${routeId}/${stopId}`;
  const deadline = Date.now() + REQUEST_MS;
  const { data, ...info } = checkRoute
    ? await feed<GmbRouteEta>(GMB_DIRECT_BASE + path, "route-stop", 3500)
      .catch(error => {
        const left = Math.min(REQUEST_MS, deadline - Date.now());
        if (left <= 0) throw error;
        return feed<GmbRouteEta>(GMB_BASE + path, "route-proxy", left);
      })
    : await getGmbStop(stopId);
  const matches = data.filter(r =>
    (r.route_id === routeId || (checkRoute && r.route_id == null)) &&
    (routeSeq == null || r.route_seq === routeSeq) &&
    (stopSeq == null || r.stop_seq === stopSeq));
  const active = matches.filter(r => r.enabled === true);
  if (!active.length) {
    return { ...info, entries: [], availability: matches.length ? "disabled" : "missing" };
  }
  const entries = active.flatMap(r => {
    if (!Array.isArray(r.eta)) throw new Error("Invalid minibus predictions");
    return r.eta.map((item): EtaEntry => ({
      co: "GMB", route: String(routeId), dir: String(r.route_seq),
      seq: r.stop_seq, stop: String(stopId),
      eta_seq: item.eta_seq, eta: item.timestamp || null,
      diff: Number.isFinite(item.diff) ? item.diff : undefined,
      dest_tc: destTc, dest_en: destEn,
      rmk_tc: item.remarks_tc ?? "", rmk_en: item.remarks_en ?? "",
      // Response time is recorded separately in generatedAt. No fix time is supplied.
      data_timestamp: "",
    }));
  });
  return { ...info, entries };
}

// Preserve the simple stop API for callers that only need a list.
export async function getGmbEta(stopId: number, routeId: number, destTc: string, destEn: string) {
  return (await getGmbForecast({ stopId, routeId, destTc, destEn })).entries;
}
