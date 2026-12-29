import React from "react";
import { clearReports, readReports, recentSamples, saveReport, type ObservationType } from "@/lib/eta-log";
import type { Station } from "@/lib/stations";

export function EtaReport({ station, route, close }: {
  station: Station;
  route: string;
  close: () => void;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [reports, setReports] = React.useState(() => readReports(Date.now()));
  const [message, setMessage] = React.useState("");
  const [saved, setSaved] = React.useState(false);
  const [confirmClear, setConfirmClear] = React.useState(false);

  React.useEffect(() => {
    dialog.current?.showModal();
  }, []);

  function record(observation: ObservationType) {
    const at = Date.now();
    const keys = station.routes.filter(s => s.displayRoute === route).map(s => s.key);
    const samples = recentSamples.capture(keys, at);
    const ok = saveReport({ station: station.id, route, at, observation, samples });
    setSaved(ok);
    setMessage(ok ? "已儲存在此裝置" : "無法儲存，請檢查瀏覽器儲存空間");
    if (ok) setReports(readReports(at));
  }

  function download() {
    const blob = new Blob([JSON.stringify({ version: "1.1", reports }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "BusComing-v1.1.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function remove() {
    if (!confirmClear) return setConfirmClear(true);
    const ok = clearReports();
    if (ok) {
      setReports([]);
      setSaved(false);
    }
    setMessage(ok ? "已清除本機紀錄" : "未能清除紀錄");
    setConfirmClear(false);
  }

  const button = "border border-foreground py-2 px-3 disabled:opacity-50";
  return (
    <dialog ref={dialog} onClose={close} aria-labelledby="report-title"
      className="fixed m-auto w-[min(90vw,24rem)] p-5 border border-foreground bg-background text-foreground backdrop:bg-black/40">
      <div className="flex items-center justify-between gap-2">
        <h2 id="report-title" className="font-bold text-lg">{station.label} · {route}</h2>
        <button type="button" className="underline p-2" onClick={() => dialog.current?.close()}>關閉</button>
      </div>
      <p className="text-sm my-3">只在此裝置儲存最近 10 分鐘嘅相關預報。最多保留 20 筆紀錄，7 日後開啟時清理。</p>
      <div className="flex flex-col gap-2">
        <button type="button" className={button} disabled={saved} onClick={() => record("missed")}>車到咗，表內冇顯示</button>
        <button type="button" className={button} disabled={saved} onClick={() => record("shown")}>車到咗，表內有顯示</button>
        <button type="button" className={button} disabled={saved} onClick={() => record("no-vehicle")}>有預報，但未見車</button>
      </div>
      <p role="status" className="text-sm my-3">{message}</p>
      <div className="flex flex-wrap gap-3 justify-between text-sm">
        <button type="button" className="underline py-2" disabled={!reports.length} onClick={download}>匯出全部紀錄（{reports.length}）</button>
        <button type="button" className="underline py-2" disabled={!reports.length} onClick={remove}>{confirmClear ? "確認清除全部" : "清除紀錄"}</button>
      </div>
    </dialog>
  );
}
