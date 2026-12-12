export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return (m >= 10 ? Math.round(m) : Number(m.toFixed(1))) + "M";
  }
  if (n >= 10_000) return Math.round(n / 1_000) + "K";
  if (n >= 1_000) return Number((n / 1_000).toFixed(1)) + "K";
  return String(n);
}

export function formatCost(cost: number): string {
  if (!(cost > 0)) return "";
  if (cost < 0.0001) return "<$0.0001";
  if (cost < 0.01) return "$" + cost.toFixed(4);
  if (cost < 1) return "$" + cost.toFixed(3);
  return "$" + cost.toFixed(2);
}

export function formatDuration(ms: number): string {
  if (!(ms >= 0)) return "0ms";
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 60_000) return (ms / 1000).toFixed(1) + "s";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

export function shortModelId(full: string): string {
  const slash = full.indexOf("/");
  return slash >= 0 ? full.slice(slash + 1) : full;
}

/** Slice at UTF-16 offsets without leaving half a surrogate pair at either edge. */
export function sliceText(s: string, start: number, end = s.length): string {
  const first = s.charCodeAt(start);
  const last = s.charCodeAt(end - 1);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(start, end);
}

export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  const summary = sliceText(s, 0, half) + "\n[… truncated …]\n" + sliceText(s, s.length - half);
  // Copy the small summary instead of retaining large backing strings through slices/ropes.
  return Buffer.from(summary, "utf16le").toString("utf16le");
}

export function clipOneLine(s: string, max: number): string {
  const single = s.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : Buffer.from(sliceText(single, 0, max - 1) + "…", "utf16le").toString("utf16le");
}
