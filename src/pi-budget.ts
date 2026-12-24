import * as modules from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PI_AI_VERSION, type TranscriptContext } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateTokens, getPackageDir } from "@earendil-works/pi-coding-agent";

type Estimator = typeof import("@earendil-works/pi-ai/utils/estimate");
type Limits = typeof import("@earendil-works/pi-ai/api/simple-options");

/**
 * Pi injects the package roots into extensions, but not these two import-only
 * subpaths. Resolve the host's matching SDK from its public package exports.
 * Never search the user's project or assume a node_modules/dist layout.
 */
function hostBudget() {
  try {
    const base = pathToFileURL(join(getPackageDir(), "package.json"));
    const manifest = modules.findPackageJSON?.("@earendil-works/pi-ai", base);
    if (!manifest) return;
    const load = modules.createRequire(manifest);
    const pkg = load(manifest);
    if (pkg.name !== "@earendil-works/pi-ai" || pkg.version !== PI_AI_VERSION) return;
    function exported(group: string, name: string) {
      const entry = pkg.exports?.["./" + group + "/" + name] ?? pkg.exports?.["./" + group + "/*"];
      const path = typeof entry === "string" ? entry : entry?.import;
      if (typeof path === "string" && path.startsWith("./")) return load(path.replace("*", name));
    }
    const estimate: Estimator | undefined = exported("utils", "estimate");
    const limits: Limits | undefined = exported("api", "simple-options");
    if (typeof estimate?.estimateMessageTokens === "function" && typeof estimate.estimateContextTokens === "function" &&
        typeof estimate.estimateTextTokens === "function" && typeof limits?.clampMaxTokensToContext === "function" &&
        Number.isFinite(limits.MIN_ANSWER_TOKENS)) return { estimate, limits };
  } catch {
    // A standalone Pi binary can embed the entire SDK without any loadable files.
  }
}

const sdk = hostBudget();
export const limits = sdk?.limits;
export const estimateMessageTokens = sdk?.estimate.estimateMessageTokens ?? estimateTokens;
export const estimateTextTokens = sdk?.estimate.estimateTextTokens ??
  ((content: string) => estimateTokens({ role: "user", content, timestamp: 0 }));

/** With only Pi's root exports, retain usage anchors for unchanged prefixes.
 * The provider still applies its own final output clamp before sending. */
export function estimateInput(context: TranscriptContext) {
  if (sdk) return sdk.estimate.estimateContextTokens(context).tokens;
  let tokens = 0;
  let newest = -Infinity;
  for (const message of context.messages) {
    const usage = message.role === "assistant" && message.timestamp >= newest &&
      message.stopReason !== "aborted" && message.stopReason !== "error" && calculateContextTokens(message.usage);
    tokens = usage || tokens + estimateTokens(message);
    newest = Math.max(newest, message.timestamp);
  }
  return tokens;
}
