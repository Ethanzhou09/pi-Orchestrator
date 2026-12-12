import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { clipOneLine, sliceText } from "./format.ts";
import { t } from "./i18n.ts";
import type { Stage } from "./workflow-state.ts";

// Match the entire quoted value even when the provider cut off the closing quote.
// Plain words such as "key" only introduce a value after a separator or a CLI flag.
const name = /(?:(?:x-)?api[_-]?key|(?:(?:access|refresh|auth|api|id)[_-]?)?token|(?:client[_-]?)?secret|password|key|(?:proxy-)?authorization)/;
const assignment = String.raw`(\b${name.source}["']?\s*[:=]\s*|--${name.source}\s+)`;
const value = /(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|(?:(?:bearer|basic|token|apikey)\s+)?[^\s,"'&}]+)/;
const credential = new RegExp(assignment + value.source, "gi");

/** Best-effort masking for display only. Keep exact execution and recovery data separate. */
export function diagnosticText(raw: string, limit: number): string {
  const text = replaceControlCharacters(stripTerminalSequences(sliceText(raw, 0, 8192)))
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(credential, "$1[redacted]")
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s,"'&]+/gi, "$1[redacted]")
    .replace(/\bsk-[a-z0-9_-]{12,}/gi, "[redacted]");
  return clipOneLine(text, limit);
}

export function modelFailure(
  model: string, stage: Stage, reason: string, error?: unknown, status?: number, m = t(),
): Error {
  const labels = m.run;
  const phase = { plan: m.workflow.stagePlan, execute: m.workflow.stageExecute, review: m.workflow.stageReview }[stage];
  const parts = [phase, diagnosticText(model, 120)];
  if (reason === "length") return new Error([...parts, labels.outputCutShort].join(" · "));
  if (reason === "overflow") return new Error([...parts, labels.contextFull].join(" · "));
  const message = diagnosticText(error instanceof Error ? error.message : String(error ?? ""), 360);
  if (status && status >= 400 && !message.includes(String(status))) parts.push("HTTP " + status);
  if (message) parts.push(message);
  else if (!status || status < 400) parts.push(reason);
  if (/insufficient[_ ]quota|billing[_ ]hard[_ ]limit|credit balance/i.test(message)) parts.push(labels.checkQuota);
  else if (status === 401 || /\b401\b|invalid.?api.?key|unauthorized|authentication/i.test(message)) parts.push(labels.checkLogin);
  else if (status === 403 || /\b403\b|forbidden/i.test(message)) parts.push(labels.checkAccess);
  else if (status === 429 || /\b429\b|rate.?limit|too many requests/i.test(message)) parts.push(labels.rateLimited);
  else if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error/i.test(message)) parts.push(labels.checkNetwork);
  return new Error(parts.join(" · "));
}
