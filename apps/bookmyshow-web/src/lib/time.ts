export interface Remaining {
  ms: number;
  expired: boolean;
  /** "4:07" */
  label: string;
}

export function remaining(expiresAt: number, now: number): Remaining {
  const ms = Math.max(0, expiresAt - now);
  const total = Math.ceil(ms / 1000);
  const label = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  return { ms, expired: ms === 0, label };
}

export function formatShowTime(epochMs: number, locale = "en-IN"): string {
  return new Date(epochMs).toLocaleString(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatRuntime(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
