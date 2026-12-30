import React from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { SHUTTLE_TIMETABLE } from "@/lib/shuttle";
import { STATIONS, type Station } from "@/lib/stations";
import { getStopDetail } from "@/lib/ctb-api";
import { boardView, scheduled, type RouteSource, type RouteStatus, type Row, type Snapshot } from "@/lib/eta-board";
import { readReports, recentSamples } from "@/lib/eta-log";
import { Monitor, upstreamTracker } from "@/lib/monitor";
import { diagnostics, RESET_KEY } from "@/lib/diagnostics";
import { EtaReport } from "./EtaReport";
import { formatEta, formatTime, minutesUntil } from "@/lib/utils";

// ─── Hooks ───────────────────────────────────────────────────────────────────

function useStopDetail(station: Station) {
  return useQueries({
    queries: [{
      queryKey: ["stop-detail", station.ctbStopId],
      queryFn: () => getStopDetail(station.ctbStopId),
      staleTime: 60 * 60_000,
    }],
  })[0];
}

function useAllEtas(station: Station, monitor: Monitor) {
  const client = useQueryClient();
  return useQueries({
    queries: station.routes.map((src) => {
      const queryKey = ["eta", station.id, src.key];
      return {
        queryKey,
        queryFn: () => monitor.query(station.id, src, client.getQueryData<Snapshot>(queryKey), {
          publish: data => client.setQueryData(queryKey, data),
          refetch: () => { void client.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false }); },
        }),
        refetchOnReconnect: "always" as const,
        staleTime: 10_000,
        networkMode: src.local ? "always" as const : "online" as const,
        retry: false,
      };
    }),
  });
}

// ─── Sub-components ──────────────────────────────────────────────────────────

function RouteBadge({ type, label, status = "ready", report }: {
  type: "bus" | "minibus";
  label: string;
  status?: RouteStatus;
  report?: () => void;
}) {
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  React.useEffect(() => cancel, []);
  const isMinibus = type === "minibus";
  const statusLabel = {
    ready: "已有到站預報",
    loading: "載入中",
    unavailable: "暫未提供到站預報",
    error: "部分或全部來源失效，稍後重試",
    partial: "部分預報待確認",
  }[status];
  const colors = status === "error" || status === "partial"
    ? "bg-orange-100 text-orange-800 border-orange-500"
    : status === "loading" || status === "unavailable"
      ? "bg-stone-200 text-stone-600 border-stone-400"
      : isMinibus
        ? "bg-foreground text-background border-foreground"
        : "bg-transparent text-foreground border-foreground";
  const hint = report ? "。長按或按 Enter 記錄到站情況" : "";
  return (
    <span
      role={report ? "button" : undefined}
      tabIndex={report ? 0 : undefined}
      onKeyDown={report && (e => {
        if (!e.repeat && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          report();
        }
      })}
      onPointerDown={report && (e => {
        if (e.button !== 0 || !e.isPrimary) return;
        cancel();
        timer.current = setTimeout(report, 650);
      })}
      onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
      onContextMenu={report && (e => e.preventDefault())}
      style={report ? { WebkitTouchCallout: "none", userSelect: "none" } : undefined}
      data-status={status}
      title={statusLabel + hint}
      aria-label={`${isMinibus ? "小巴" : "巴士"} ${label}：${statusLabel}${hint}`}
      className={`font-mono text-sm tracking-tight leading-none px-2 py-1 shrink-0 min-w-[44px] text-center border ${colors}`}
    >
      {label}
    </span>
  );
}

function EtaRow({ entry, now }: { entry: Row; now: number }) {
  const mins = minutesUntil(entry.eta, now);
  const isArriving = !entry.unconfirmed && !scheduled(entry) && mins !== null && mins <= 1;
  const remark = entry.unconfirmed ? "上次預報" : entry.rmk_tc || (scheduled(entry) ? "原定班次" : "");

  return (
    <div className="grid grid-cols-[1fr_auto] gap-4 py-3 border-b border-muted-foreground/30 items-center">
      <div className="flex flex-row items-center gap-3 min-w-0">
        <RouteBadge type={entry.type} label={entry.displayRoute} status={entry.unconfirmed ? "partial" : "ready"} />
        <div className="min-w-0 flex flex-col">
          <div className="text-foreground font-bold text-base tracking-tight truncate leading-tight">
            {entry.dest_tc || entry.dest_en}
          </div>
          {remark && (
            <div className="text-muted-foreground text-xs uppercase tracking-widest font-mono">
              {remark}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col items-end shrink-0">
        <div
          className={`font-mono font-bold text-2xl tabular-nums tracking-tighter leading-none ${
            isArriving ? "text-accent" : "text-foreground"
          }`}
        >
          {entry.unconfirmed ? "待確認" : entry.co === "SHUTTLE" && mins !== null && mins <= 1
            ? (mins <= 0 ? "開出" : "即將開出")
            : scheduled(entry) && mins === 0 ? "原定時間" : formatEta(entry.eta, now)}
        </div>
        {entry.eta && (
          <div className="text-muted-foreground font-mono text-xs tabular-nums uppercase tracking-widest">
            {formatTime(entry.eta)}
          </div>
        )}
      </div>
    </div>
  );
}

function LoadingRow() {
  return (
    <div>
      {[0, 1, 2, 3, 4].map((i) => (
        <div
          key={i}
          className="grid grid-cols-[1fr_auto] gap-4 py-3 border-b border-muted-foreground/30 items-center"
        >
          <div className="flex flex-row items-center gap-3">
            <div className="w-[44px] h-[26px] bg-muted animate-pulse" />
            <div className="h-5 w-36 bg-muted animate-pulse" />
          </div>
          <div className="h-7 w-20 bg-muted animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function NoBusRow() {
  return (
    <div className="flex items-center justify-center py-12 text-muted-foreground">
      <span className="font-mono text-sm uppercase tracking-widest">No departures</span>
    </div>
  );
}

// ─── Sync button ─────────────────────────────────────────────────────────────

function SyncButton({
  onClick,
  disabled,
  isFetching,
}: {
  onClick: () => void;
  disabled: boolean;
  isFetching: boolean;
}) {
  const [hovered, setHovered] = React.useState(false);

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title="Refresh"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="relative overflow-hidden border border-foreground font-mono text-xs tracking-[0.2em] uppercase px-3 py-[3px] disabled:opacity-40 disabled:cursor-not-allowed"
    >
      {/* Wipe fill */}
      <span
        aria-hidden
        className="absolute inset-0"
        style={{
          background: "hsl(var(--foreground))",
          transform: hovered ? "translateX(0)" : "translateX(-100%)",
          transition: "transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
        }}
      />
      {/* Content */}
      <span
        className="relative z-10 flex items-center gap-1.5"
        style={{
          color: hovered ? "hsl(var(--background))" : "hsl(var(--foreground))",
          transition: "color 0.15s",
        }}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`w-3 h-3 shrink-0 ${isFetching ? "animate-spin" : ""}`}
        >
          <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
          <path d="M8 16H3v5" />
        </svg>
        {isFetching ? "Sync…" : "Sync"}
      </span>
    </button>
  );
}

// ─── Main board ──────────────────────────────────────────────────────────────

export default function BusBoard() {
  React.useEffect(() => {
    readReports(Date.now());
    const reset = (event: StorageEvent) => {
      if (event.key !== RESET_KEY && event.key !== null) return;
      diagnostics.token();
      recentSamples.clear();
      upstreamTracker.clear();
    };
    window.addEventListener("storage", reset);
    return () => window.removeEventListener("storage", reset);
  }, []);
  const [selectedId, setSelectedId] = React.useState(STATIONS[0].id);
  const station = STATIONS.find((item) => item.id === selectedId)!;

  function handleTabKey(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % STATIONS.length;
    else if (event.key === "ArrowLeft") next = (index + STATIONS.length - 1) % STATIONS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = STATIONS.length - 1;
    else return;
    event.preventDefault();
    setSelectedId(STATIONS[next].id);
    document.getElementById(`station-tab-${STATIONS[next].id}`)?.focus();
  }

  return (
    <div className="min-h-screen bg-background text-foreground p-4 md:p-8 selection:bg-foreground selection:text-background">
      <div role="tablist" aria-label="選擇車站" className="flex items-stretch gap-4 mb-5">
        {STATIONS.map((item, index) => (
          <button key={item.id} id={`station-tab-${item.id}`} role="tab"
            type="button" aria-selected={selectedId === item.id}
            aria-controls={`station-panel-${item.id}`} tabIndex={selectedId === item.id ? 0 : -1}
            onClick={() => setSelectedId(item.id)} onKeyDown={(event) => handleTabKey(event, index)}
            className={`min-w-28 border-b-[3px] px-4 pt-2 pb-3 text-lg font-medium bg-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground ${
              selectedId === item.id ? "text-foreground border-foreground" : "text-muted-foreground border-transparent hover:text-foreground"
            }`}>
            {item.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`station-panel-${station.id}`} aria-labelledby={`station-tab-${station.id}`}>
        <StationBoard key={station.id} station={station} />
        {station.id === "siu-lam" && <TsuenWanShuttleTimetable />}
      </div>
    </div>
  );
}

function StationBoard({ station }: { station: Station }) {
  const stopQuery = useStopDetail(station);
  const [monitor] = React.useState(() => new Monitor());
  const etaQueries = useAllEtas(station, monitor);

  const stopName = stopQuery.data?.name_tc ?? stopQuery.data?.name_en ?? station.name;
  const isFetching = etaQueries.some(q => q.isFetching);
  const client = useQueryClient();
  const [offline, setOffline] = React.useState(() => !navigator.onLine);
  const [reportRoute, setReportRoute] = React.useState<string>();
  const [, tick] = React.useReducer(n => n + 1, 0);

  const refetchAll = React.useCallback(() => {
    void client.refetchQueries(
      { queryKey: ["eta", station.id], type: "active" },
      { cancelRefetch: false },
    );
  }, [client, station.id]);

  React.useEffect(() => {
    monitor.active = true;
    const flush = () => { recentSamples.pause(); diagnostics.read(Date.now()); };
    const timer = setInterval(() => {
      tick();
      const keys = monitor.clock.due(station.routes, key => {
        const state = client.getQueryState<Snapshot>(["eta", station.id, key]);
        return { data: state?.data, failed: state?.status === "error" };
      }, Date.now(), document.visibilityState === "visible", navigator.onLine);
      if (keys.size) void client.refetchQueries({
        queryKey: ["eta", station.id], type: "active",
        predicate: query => keys.has(String(query.queryKey[2])),
      }, { cancelRefetch: false });
    }, 1000);
    const disconnected = () => {
      setOffline(true);
      for (const source of station.routes) {
        if (!source.local) diagnostics.offline(station.id, source, Date.now());
      }
    };
    const connected = () => setOffline(false);
    const resume = () => {
      if (document.visibilityState !== "visible") { flush(); return; }
      tick();
      refetchAll();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("offline", disconnected);
    window.addEventListener("online", connected);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    return () => {
      clearInterval(timer);
      monitor.active = false;
      flush();
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("offline", disconnected);
      window.removeEventListener("online", connected);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", resume);
    };
  }, [refetchAll, client, monitor, station]);

  const now = Date.now();
  const board = boardView(station.routes, etaQueries.map((q, i) => ({
    data: q.data,
    isPending: q.isPending && !q.isPaused,
    isError: q.isError || q.isPaused || (offline && !station.routes[i].local),
  })), now);
  React.useEffect(() => {
    if (document.visibilityState === "visible") board.views.forEach(view => recentSamples.record(view, now));
  }, [board.views, now]);

  const { rows: allEntries, lastUpdatedAt, routeStatus, partial } = board;
  const lastUpdated = lastUpdatedAt
    ? new Date(lastUpdatedAt).toLocaleTimeString("en-GB", {
        timeZone: "Asia/Hong_Kong", hour: "2-digit", minute: "2-digit", second: "2-digit",
      })
    : null;
  const secondsStale = Math.floor((now - lastUpdatedAt) / 1000);
  const isStale = secondsStale > 20;

  // Unique routes for the header (in display order, no duplicates)
  const headerRoutes: RouteSource[] = [];
  const seen2 = new Set<string>();
  for (const src of station.routes) {
    if (!seen2.has(src.displayRoute)) {
      seen2.add(src.displayRoute);
      headerRoutes.push(src);
    }
  }

  return (
    <div className="flex flex-col">
      {/* Header */}
      <header className="flex flex-row items-end justify-between pb-3 border-b-2 border-accent">
        <div className="flex flex-col gap-0.5">
          <div className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
            Station / 站
          </div>
          <h1 className="font-bold text-2xl tracking-tight leading-none text-foreground">
            {stopName}
          </h1>
        </div>
        <div className="flex flex-col items-end gap-1">
          <SyncButton onClick={refetchAll} disabled={isFetching} isFetching={isFetching} />
          <LiveClock />
        </div>
      </header>

      {/* List */}
      <main className="flex-1 flex flex-col mt-3">
        {/* Route summary strip */}
        <div className="flex items-center gap-3 pb-2 border-b border-muted-foreground/30">
          <span className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground shrink-0">
            Monitoring {headerRoutes.length} routes
          </span>
          <div className="flex flex-wrap gap-1.5 flex-1">
            {headerRoutes.map((src) => (
              <RouteBadge key={src.key} type={src.type} label={src.displayRoute}
                report={src.local ? undefined : () => setReportRoute(src.displayRoute)}
                status={routeStatus(src.displayRoute)} />
            ))}
          </div>
        </div>

        <div className="grid grid-cols-[1fr_auto] gap-4 pb-2 mt-2 border-b border-foreground items-end font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="w-[44px] text-center">Line</span>
            <span>Destination</span>
          </div>
          <span className="text-right">Depart</span>
        </div>

        <div className="flex flex-col">
          {!allEntries.length && board.loading ? (
            <LoadingRow />
          ) : !allEntries.length && board.error ? (
            <div className="flex flex-col items-center justify-center py-24 text-muted-foreground">
              <p className="font-mono text-2xl uppercase tracking-widest">System Error</p>
            </div>
          ) : allEntries.length === 0 ? (
            <NoBusRow />
          ) : (
            allEntries.map((entry) => (
              <EtaRow
                key={`${entry.source}-${entry.dir}-${entry.seq}-${entry.eta_seq}-${entry.eta}-${entry.dest_tc}`}
                now={now}
                entry={entry}
              />
            ))
          )}
        </div>
      </main>

      {reportRoute && <EtaReport station={station} route={reportRoute} close={() => setReportRoute(undefined)} />}

      {/* Footer */}
      <footer className="mt-4 pt-3 border-t border-muted-foreground/30 flex items-center justify-between font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
        <div className="flex items-center gap-4">
          <span className={isFetching ? "animate-pulse" : ""}>
            Status: {board.error ? "Offline" : partial ? "Partial" : isFetching ? "Syncing" : "Active"}
          </span>
          {lastUpdated && (
            <span className={isStale ? "text-destructive" : ""}>
              {isStale
                ? `Stale · ${secondsStale}s ago`
                : `Updated: ${lastUpdated}`}
            </span>
          )}
        </div>
        <span>Data: TD / CTB / KMB</span>
      </footer>
    </div>
  );
}

// ─── Live clock ──────────────────────────────────────────────────────────────

function LiveClock() {
  const [time, setTime] = React.useState(new Date());

  React.useEffect(() => {
    const id = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="flex flex-col items-end gap-0.5">
      <div className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
        Current Time
      </div>
      <div className="font-mono font-bold text-2xl tabular-nums tracking-tighter leading-none text-foreground">
        {time.toLocaleTimeString("en-GB", {
          timeZone: "Asia/Hong_Kong",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })}
      </div>
    </div>
  );
}

function TsuenWanShuttleTimetable() {
  return (
    <details className="mt-6 border-t-2 border-accent pt-3">
      <summary className="cursor-pointer font-bold text-base py-2 focus-visible:outline-2 focus-visible:outline-foreground">
        荃灣穿梭巴士時間表 · 浪／海琴軒開出
      </summary>
      <p className="text-xs text-muted-foreground mt-1 mb-3">
        按提供時間表（2023年10月1日起生效），往港鐵荃灣站，以下為固定開出時間。
      </p>
      <div className="grid grid-cols-3 gap-2 md:gap-4">
        {SHUTTLE_TIMETABLE.map((day) => (
          <section key={day.label} aria-label={day.label} className="border border-muted-foreground/30">
            <h2 className="font-bold text-xs md:text-sm text-center p-2 border-b border-foreground min-h-12 flex items-center justify-center">
              {day.label}
            </h2>
            <ul className="text-center font-mono text-sm tabular-nums">
              {day.times.map((time) => <li key={time} className="py-1 border-b border-muted-foreground/20 last:border-b-0">{time}</li>)}
            </ul>
          </section>
        ))}
      </div>
    </details>
  );
}
