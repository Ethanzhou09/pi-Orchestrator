import { normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import { DEFAULT_COMPACTION_SETTINGS, shouldCompact } from "@earendil-works/pi-coding-agent";
import { t } from "./i18n.ts";
import { limits } from "./pi-budget.ts";
import { modelName } from "./profile.ts";

/** One physical model and window. Pressure and final SDK output clamping are separate decisions. */
export function roleBudget(model: Model<Api>, window: number, settings = DEFAULT_COMPACTION_SETTINGS) {
  const effectiveModel = window === model.contextWindow ? model : { ...model, contextWindow: window };
  const nativeRoom = limits?.clampMaxTokensToContext(effectiveModel, normalizeContext({ messages: [] }), window) ?? window;
  // Custom transports can support a window smaller than Pi's safety margin.
  const tiny = nativeRoom <= 1;
  const capacity = tiny ? window : nativeRoom;
  const compactAt = settings.enabled && settings.reserveTokens < window ? window - settings.reserveTokens : undefined;
  const answerRoom = tiny ? model.maxTokens : Math.min(limits?.MIN_ANSWER_TOKENS ?? 0, model.maxTokens);
  const available = capacity > answerRoom ? capacity - answerRoom : capacity - 1;
  const inputLimit = Math.min(compactAt ?? available, available);

  function tooLarge(used: number) {
    return new Error(t().context.windowTooSmall({
      model: modelName(model), window, modelWindow: model.contextWindow, used, inputLimit, reserve: window - inputLimit,
    }));
  }
  function pressure(used: number) {
    if (compactAt !== undefined && shouldCompact(used, window, settings)) return "threshold" as const;
    if (used > available) return "capacity" as const;
  }
  function fitsWithReply(used: number, exchangeCost: number) {
    if (tiny) return used < window;
    // The preferred answer reserve may not fit alongside the tools. Keep a short
    // exchange only if Pi still has at least as much room for the next reply.
    return (compactAt === undefined || used <= compactAt) && capacity - used >= exchangeCost;
  }
  function outputLimit(context: Context, estimatedInput: number) {
    const maximum = tiny || !limits ? Math.min(model.maxTokens, window - estimatedInput)
      : model.maxTokens <= answerRoom && estimatedInput <= available ? model.maxTokens
      : limits.clampMaxTokensToContext(effectiveModel, normalizeContext(context), model.maxTokens);
    if (maximum <= 1) throw tooLarge(estimatedInput);
    return maximum;
  }
  return { inputLimit, tiny, tooLarge, pressure, fitsWithReply, outputLimit, keepRecentTokens: settings.keepRecentTokens };
}
