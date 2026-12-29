import { getCtbEta, getGmbForecast, getKmbEta } from "./ctb-api.ts";
import type { RouteSource } from "./eta-board.ts";
import { getShuttleDepartures } from "./shuttle.ts";

// Shared bus/mini-bus stop location
const CTB_STOP_ID = "001016";        // CTB stop — 鴨巴甸街, 堅道
const KMB_103_STOP_ID = "2ECC1DBA0C28E93C"; // KMB stop — 鴨巴甸街, 堅道, 往竹園邨
const GMB_STOP_ID = 20000018;         // GMB stop — 堅道, 城皇街
const GMB_ROUTE_ID = 2006738;         // GMB route 31 route_id

function minibus(key: string, displayRoute: string, stopId: number, routeId: number,
                 routeSeq: number, stopSeq: number, destTc: string, destEn: string): RouteSource {
  const target = { stopId, routeId, routeSeq, stopSeq, destTc, destEn };
  return {
    key, displayRoute, type: "minibus",
    fetchFn: () => getGmbForecast(target),
    checkFn: () => getGmbForecast(target, true),
  };
}

const ABERDEEN_ROUTES: RouteSource[] = [
  {
    key: "ctb-13",
    displayRoute: "13",
    type: "bus",
    fetchFn: () => getCtbEta("CTB", "002733", "13"),
  },
  {
    key: "ctb-40m",
    displayRoute: "40M",
    type: "bus",
    fetchFn: () => getCtbEta("CTB", CTB_STOP_ID, "40M"),
  },
  // CTB outbound and KMB inbound both go to 竹園邨.
  {
    key: "ctb-103",
    displayRoute: "103",
    type: "bus",
    fetchFn: () => getCtbEta("CTB", CTB_STOP_ID, "103", "O"),
  },
  {
    key: "kmb-103",
    displayRoute: "103",
    type: "bus",
    fetchFn: () => getKmbEta(KMB_103_STOP_ID, "103", "I"),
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
      { key: "ctb-952", displayRoute: "952", type: "bus",
        fetchFn: () => getCtbEta("CTB", "001893", "952", "O") },
      minibus("gmb-140m", "140M", 20002043, 2004598, 1, 11, "青衣站", "Tsing Yi Station"),
      { key: "shuttle-tsuen-wan", displayRoute: "穿梭", type: "bus",
        local: true, fetchFn: async () => ({ via: "timetable", receivedAt: Date.now(), entries: getShuttleDepartures() }) },
    ],
  },
];
