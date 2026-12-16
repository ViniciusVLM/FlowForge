import { LlmError, type LlmProvider } from "@flowforge/core";
import type { LlmMetrics } from "./metrics.js";

/** Embrulha um provedor para medir duração, erros e tokens, sem mudar o comportamento dele. */
export const instrumentLlm = (provider: LlmProvider, metrics: LlmMetrics): LlmProvider => ({
  name: provider.name,
  complete: async (request) => {
    const startedAt = performance.now();
    try {
      const response = await provider.complete(request);
      metrics.llmCall({
        provider: provider.name,
        outcome: "success",
        durationMs: performance.now() - startedAt,
        response: { model: response.model, inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens },
      });
      return response;
    } catch (error) {
      metrics.llmCall({
        provider: provider.name,
        outcome: error instanceof LlmError ? error.code : "UNKNOWN",
        durationMs: performance.now() - startedAt,
      });
      throw error;
    }
  },
});
