import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { clipOneLine, sliceText } from "./format.ts";
import type { ShellTool } from "./host-tools.ts";
import { t } from "./i18n.ts";
import type { Stage } from "./workflow-state.ts";

// Match the entire quoted value even when the provider cut off the closing quote.
// Plain words such as "key" only introduce a value after a separator or a CLI flag.
const name = /(?:[a-z][a-z\d_]*_(?:api_?key|token|secret|password)|(?:x-)?api[_-]?key|(?:(?:access|refresh|auth|api|id)[_-]?)?token|(?:client[_-]?)?secret|password|key|(?:proxy-)?authorization)/;
const assignment = String.raw`(\b${name.source}["']?\s*[:=]\s*|--${name.source}\s+)`;
const quoted = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/;
const scheme = /(?:(?:bearer|basic|token|apikey)\s+)?/;
function fieldPattern(bare: RegExp) {
  return new RegExp(assignment + "(?:\\[redacted\\](?=[;|<>])|" + quoted.source + "|" + scheme.source + bare.source + ")", "gi");
}
const credential = fieldPattern(/[^\s,"'&}]+/);
const shellCredential = fieldPattern(/(?:[\\\x60].|[^\s"'&\\\x60])+/);

/** Best-effort masking for display only. Keep exact execution and recovery data separate. */
export function maskCredentials(text: string, pattern = credential): string {
  return text
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(pattern, "$1[redacted]")
    .replace(/(\b(?:Bearer|Basic)\s+)(?:\[redacted\](?=[;|<>])|[^\s,"'&]+)/gi, "$1[redacted]")
    .replace(/\bsk-[a-z0-9_-]{12,}/gi, "[redacted]");
}

const bidiControls = /[\u202a-\u202e\u2066-\u2069]/g;

/** Multi-line display only. Preserve the original tool result and validated model handoff. */
export function displayText(text: string): string {
  // A snapshot can end inside an OSC title/hyperlink or a CSI escape. Hide the unfinished tail.
  const clean = stripTerminalSequences(text)
    .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*$/, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*$/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\t/g, " ");
  return maskCredentials(clean)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]+/gi, "[redacted]")
    .replace(/[\ud800-\udfff]/gu, "�");
}

/** Keep shell separators outside masked values. Treat quoted and escaped separators as data. */
export function maskCommand(raw: string, shell: ShellTool): string {
  const text = stripTerminalSequences(raw).replace(bidiControls, "");
  const escape = shell === "powershell" ? "`" : "\\";
  let quote = "", start = 0, display = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === escape && quote !== "'") { i++; continue; }
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (";|&<>\r\n".includes(c)) {
      display += maskCredentials(text.slice(start, i), shellCredential) + c;
      start = i + 1;
    }
  }
  return display + maskCredentials(text.slice(start), shellCredential);
}

export function commandLabel(raw: string, shell: ShellTool, limit: number): string {
  const masked = maskCommand(sliceText(raw, 0, 8192), shell).replace(/\r\n?|\n/g, " ↵ ");
  return clipOneLine(replaceControlCharacters(masked), limit);
}

export function diagnosticText(raw: string, limit: number): string {
  const text = replaceControlCharacters(stripTerminalSequences(sliceText(raw, 0, 8192))).replace(bidiControls, "");
  return clipOneLine(maskCredentials(text), limit);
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
