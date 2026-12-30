import { checkKmbStop, getCtbEta, getGmbForecast, getKmbEta } from "./ctb-api.ts";
import type { RouteSource } from "./eta-board.ts";
import { getShuttleDepartures } from "./shuttle.ts";

// Shared bus/mini-bus stop location
const CTB_STOP_ID = "001016";        // CTB stop — 鴨巴甸街, 堅道
const KMB_103_STOP_ID = "2ECC1DBA0C28E93C"; // KMB stop — 鴨巴甸街, 堅道, 往竹園邨
const GMB_STOP_ID = 20000018;         // GMB stop — 堅道, 城皇街
const GMB_ROUTE_ID = 2006738;         // GMB route 31 route_id

// Adjacent stops were checked against each operator's ordered stop list
// on 2026-12-30. They supply diagnostic evidence only, never board rows.
function citybus(route: string, stop: string, direction: string, upstream: string): RouteSource {
  return {
    key: "ctb-" + route.toLowerCase(), displayRoute: route, type: "bus",
    fetchFn: () => getCtbEta("CTB", stop, route, direction),
    // Bypass the shared ten-second cache on an unexpectedly empty/gapped 200.
    // A failed proxy fetch has already made this direct attempt.
    checkFn: () => getCtbEta("CTB", stop, route, direction, true),
    directCheck: true,
    upstream: { stop: upstream, fetchFn: () => getCtbEta("CTB", upstream, route, direction, true) },
  };
}

function minibus(key: string, displayRoute: string, stopId: number, routeId: number,
                 routeSeq: number, stopSeq: number, destTc: string, destEn: string): RouteSource {
  const target = { stopId, routeId, routeSeq, stopSeq, destTc, destEn };
  const previousId = stopId === GMB_STOP_ID ? 20000017 : 20002058;
  return {
    key, displayRoute, type: "minibus",
    fetchFn: () => getGmbForecast(target),
    checkFn: () => getGmbForecast(target, true),
    upstream: {
      stop: String(previousId),
      fetchFn: () => getGmbForecast({ ...target, stopId: previousId, stopSeq: stopSeq - 1 }),
    },
  };
}

const ABERDEEN_ROUTES: RouteSource[] = [
  citybus("13", "002733", "I", "002732"),
  citybus("40M", CTB_STOP_ID, "O", "001015"),
  // CTB outbound and KMB inbound both go to 竹園邨.
  citybus("103", CTB_STOP_ID, "O", "001015"),
  {
    key: "kmb-103",
    displayRoute: "103",
    type: "bus",
    fetchFn: () => getKmbEta(KMB_103_STOP_ID, "103", "I"),
    checkFn: () => checkKmbStop(KMB_103_STOP_ID, "103", "I"),
    upstream: { stop: "7D77D56CB708BCED", fetchFn: () => checkKmbStop("7D77D56CB708BCED", "103", "I") },
  },
  minibus("gmb-10", "10", GMB_STOP_ID, 2006706, 2, 17, "謝斐道", "Jaffe Road"),
  minibus("gmb-28", "28", GMB_STOP_ID, 2006476, 1, 10, "銅鑼灣(新會道)", "Causeway Bay (New Praya)"),
  minibus("gmb-28s", "28S", GMB_STOP_ID, 2006508, 1, 10, "銅鑼灣(新會道)", "Causeway Bay (New Praya)"),
  minibus("gmb-22a", "22", GMB_STOP_ID, 2000997, 1, 18, "中環(交易廣場)", "Central (Exchange Square)"),
  minibus("gmb-22b", "22", GMB_STOP_ID, 2003045, 1, 21, "中環(交易廣場)", "Central (Exchange Square)"),
  minibus("gmb-22sa", "22S", GMB_STOP_ID, 2000999, 1, 18, "中環(中環碼頭)", "Central (Ferry Piers)"),
  minibus("gmb-22sb", "22S", GMB_STOP_ID, 2003050, 1, 21, "中環(中環碼頭)", "Central (Ferry Piers)"),
  minibus("gmb-31", "31", GMB_STOP_ID, GMB_ROUTE_ID, 1, 21, "銅鑼灣(謝斐道)", "Causeway Bay (Jaffe Rd)"),
];

export interface Station {
  id: string;
  label: string;
  name: string;
  ctbStopId: string;
  routes: RouteSource[];
}

export const STATIONS: Station[] = [
  {
    id: "aberdeen",
    label: "鴨巴甸街",
    name: "鴨巴甸街, 堅道",
    ctbStopId: CTB_STOP_ID,
    routes: ABERDEEN_ROUTES,
  },
  {
    id: "siu-lam",
    label: "小欖",
    name: "小欖村, 青山公路",
    ctbStopId: "001893",
    routes: [
      citybus("952", "001893", "O", "002049"),
      minibus("gmb-140m", "140M", 20002043, 2004598, 1, 11, "青衣站", "Tsing Yi Station"),
      { key: "shuttle-tsuen-wan", displayRoute: "穿梭", type: "bus",
        local: true, fetchFn: async () => ({ via: "timetable", receivedAt: Date.now(), entries: getShuttleDepartures() }) },
    ],
  },
];
