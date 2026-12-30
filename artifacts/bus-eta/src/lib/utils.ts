import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function minutesUntil(isoString: string | null | undefined, now = Date.now()): number | null {
  if (!isoString) return null;
  const diff = Date.parse(isoString) - now;
  if (!Number.isFinite(diff) || diff < 0) return null;
  return Math.round(diff / 60000);
}

export function formatEta(isoString: string | null | undefined, now = Date.now()): string {
  if (!isoString) return "-";
  const mins = minutesUntil(isoString, now);
  if (mins === null) return "-";
  if (mins <= 0) return "即將到站";
  if (mins === 1) return "1 分鐘";
  return `${mins} 分鐘`;
}

export function formatTime(isoString: string | null | undefined): string {
  if (!isoString) return "";
  return new Date(isoString).toLocaleTimeString("zh-HK", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Hong_Kong",
    hourCycle: "h23",
  });
}
