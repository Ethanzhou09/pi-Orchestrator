import { replaceControlCharacters, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** One line of plain text before applying the host's terminal colors. */
export function plain(value: string) {
  return replaceControlCharacters(stripTerminalSequences(value)).replace(/\s+/g, " ").trim();
}

/** Keep the provider or path prefix and the distinguishing model suffix or filename. */
export function fitMiddle(value: string, width: number): string {
  if (width < 1) return "";
  const text = plain(value);
  const full = visibleWidth(text);
  if (full <= width) return text;
  if (width < 6) return truncateToWidth(text, width, "…");
  let head = Math.floor((width - 1) * 0.45);
  const separator = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  if (separator >= 0) {
    const filename = visibleWidth(text.slice(separator + 1));
    if (filename < width) head = Math.min(head, width - 1 - filename);
  }
  const tail = width - head - 1;
  return sliceByColumn(text, 0, head, true) + "…" + sliceByColumn(text, full - tail, tail, true);
}
