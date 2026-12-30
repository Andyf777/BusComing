import React from "react";
import { clearReports, readReports, recentSamples, saveReport, type ObservationType } from "@/lib/eta-log";
import { diagnostics, eventLabel, periods, RESET_KEY, summarize } from "@/lib/diagnostics";
import { arrivalAnalysis, VERSION } from "@/lib/arrival-analysis";
import { upstreamTracker } from "@/lib/monitor";
import type { Station } from "@/lib/stations";

const percent = (value: number | null) => value == null ? "—" : (100 * value).toFixed(1) + "%";
const time = (at: number) => new Date(at).toLocaleString("zh-HK", {
  timeZone: "Asia/Hong_Kong", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function EtaReport({ station, route, close }: {
  station: Station;
  route: string;
  close: () => void;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [reports, setReports] = React.useState(() => readReports(Date.now()));
  const [history, setHistory] = React.useState(() => diagnostics.read(Date.now()));
  const [slot, setSlot] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [saved, setSaved] = React.useState(false);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const stats = summarize(history, reports, station.id, route, slot);

  React.useEffect(() => {
    dialog.current?.showModal();
    const reset = (event: StorageEvent) => {
      if (event.key === RESET_KEY || event.key === null) {
        setSaved(false);
        setConfirmClear(false);
        setMessage("另一分頁已清除紀錄");
        refresh();
      }
    };
    window.addEventListener("storage", reset);
    return () => window.removeEventListener("storage", reset);
  }, []);

  function refresh() {
    const now = Date.now();
    setHistory(diagnostics.read(now));
    setReports(readReports(now));
  }

  function record(observation: ObservationType) {
    const at = Date.now();
    const keys = station.routes.filter(s => s.displayRoute === route).map(s => s.key);
    const samples = recentSamples.capture(keys, at);
    const ok = saveReport({ version: VERSION, station: station.id, route, at, observation, samples });
    setSaved(ok);
    setConfirmClear(false);
    setMessage(ok ? "已儲存在此裝置" : "無法儲存，請檢查瀏覽器儲存空間");
    refresh();
  }

  function download() {
    const now = Date.now();
    const log = diagnostics.read(now);
    const observed = readReports(now);
    const blob = new Blob([JSON.stringify({ version: VERSION, exportedAt: now,
      reports: observed, diagnostics: log, arrivalAnalysis: arrivalAnalysis(observed) }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `BusComing-v${VERSION}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function remove() {
    if (!confirmClear) return setConfirmClear(true);
    upstreamTracker.clear();
    const cleared = diagnostics.clear();
    const ok = clearReports() && cleared;
    setSaved(false);
    refresh();
    setMessage(ok ? "已清除本機紀錄" : "未能清除所有紀錄");
    setConfirmClear(false);
  }

  const button = "border border-foreground py-2 px-3 disabled:opacity-50";
  const hasRecords = reports.length + history.events.length + history.buckets.length > 0;
  return (
    <dialog ref={dialog} onClose={close} aria-labelledby="report-title"
      className="fixed m-auto w-[min(90vw,24rem)] max-h-[88dvh] overflow-y-auto p-5 border border-foreground bg-background text-foreground backdrop:bg-black/40">
      <div className="flex items-center justify-between gap-2">
        <h2 id="report-title" className="font-bold text-lg">{station.label} · {route}</h2>
        <button type="button" className="underline p-2" onClick={() => dialog.current?.close()}>關閉</button>
      </div>
      <p className="text-sm my-3">只存於本機，沒有自動上傳。每次記錄附最近 10 分鐘預報。保留最近 20 筆觀察、120 筆自動事件及查詢統計，最多 7 日。</p>
      <div className="flex flex-col gap-2">
        <button type="button" className={button} disabled={saved} onClick={() => record("missed")}>車到咗，表內冇顯示</button>
        <button type="button" className={button} disabled={saved} onClick={() => record("shown")}>車到咗，表內有顯示</button>
        <button type="button" className={button} disabled={saved} onClick={() => record("no-vehicle")}>有預報，但未見車</button>
      </div>
      <p role="status" className="text-sm my-3">{message}</p>
      <details className="border-y py-3 my-3 text-sm" onToggle={e => { if (e.currentTarget.open) refresh(); }}>
        <summary className="font-bold cursor-pointer">準確度及異常紀錄 · {route}</summary>
        <label className="flex items-center justify-between my-3">香港時間
          <select value={slot} onChange={e => { setSlot(e.target.value); refresh(); }} className="border bg-background p-1">
            <option value="">全部時段</option>
            {periods.map(p => <option key={p} value={p}>{p} 時</option>)}
          </select>
        </label>
        <dl className="grid grid-cols-[1fr_auto] gap-2 tabular-nums">
          <dt>漏報率</dt><dd>{percent(stats.missRate)} · {stats.missed}/{stats.shown + stats.missed}</dd>
          <dt>誤報率</dt><dd>{percent(stats.falseRate)} · {stats.unseen}/{stats.shown + stats.unseen}</dd>
          <dt>平均絕對誤差</dt><dd>{stats.meanError == null ? "—" : Math.round(stats.meanError) + " 秒"} · {stats.errorCount} 筆</dd>
          <dt>有效回應率</dt><dd>{percent(stats.availability)} · {stats.success}/{stats.polls}</dd>
          <dt>有效但無班次</dt><dd>{stats.empty} 次</dd>
          <dt>上一站核對</dt><dd>{stats.upstreamChecks} 次</dd>
        </dl>
        <p className="my-3 text-xs leading-relaxed">漏報按已記錄到站車次計，誤報按已核對預報計。誤差只用記錄前 45 至 75 秒嘅即時預報，限預計時間與記錄時間相差 2 分鐘內、可單獨配對嘅班次。未有樣本會顯示「—」。有效回應包括無班次。</p>
        <h3 className="font-bold">自動事件 · {stats.events.length}</h3>
        <p className="text-xs my-1">只供追查，唔計入實車漏報率。上一站預報唔會加入本站倒數。</p>
        {diagnostics.volatile && <p role="alert">瀏覽器儲存受限，部分資料只保留到關閉網頁。</p>}
        <ul className="divide-y">
          {stats.events.slice(-8).reverse().map((e,i) => <li key={i} className="py-2 flex justify-between gap-2">
            <span>{time(e.at)} · {e.source}</span><span>{eventLabel(e.kind)}</span>
          </li>)}
        </ul>
      </details>
      <div className="flex flex-wrap gap-3 justify-between text-sm">
        <button type="button" className="underline py-2" disabled={!hasRecords} onClick={download}>匯出全部紀錄</button>
        <button type="button" className="underline py-2" disabled={!hasRecords} onClick={remove}>{confirmClear ? "確認清除全部" : "清除本機紀錄"}</button>
      </div>
    </dialog>
  );
}
