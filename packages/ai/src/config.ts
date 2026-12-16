import { createUnconfiguredLlmProvider, DEFAULT_LLM_MAX_TOKENS, type LlmProvider } from "@flowforge/core";
import { z } from "zod";
import { ClaudeLlmProvider, DEFAULT_CLAUDE_MODEL, type ClaudeProviderOptions } from "./anthropic.js";

/** Variáveis de ambiente da camada de IA (API e worker). */
export const AiConfigSchema = z.object({
  /** `anthropic` (padrão) usa a API da Claude; `none` desliga a IA explicitamente. */
  LLM_PROVIDER: z.enum(["anthropic", "none"]).default("anthropic"),
  ANTHROPIC_API_KEY: z.string().trim().min(1).optional(),
  /** Modelo do Prompt-to-Workflow (o nó `ai.llm` usa o modelo da própria configuração). */
  LLM_MODEL: z.string().trim().min(1).default(DEFAULT_CLAUDE_MODEL),
  LLM_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  /** `maxTokens` do nó `ai.llm` quando a configuração do nó não define. */
  LLM_MAX_TOKENS: z.coerce.number().int().min(1).max(128_000).default(DEFAULT_LLM_MAX_TOKENS),
  /** Timeout por chamada ao modelo, em ms. */
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(600_000),
});

export type AiConfig = z.infer<typeof AiConfigSchema>;

export class AiConfigError extends Error {
  override readonly name = "AiConfigError";
}

export const loadAiConfig = (env: Readonly<Record<string, string | undefined>> = process.env): AiConfig => {
  // Variável vazia no .env (ANTHROPIC_API_KEY=) conta como ausente.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ""));
  const parsed = AiConfigSchema.safeParse(cleaned);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`).join("\n");
    throw new AiConfigError(`Configuração de IA inválida:\n${details}`);
  }
  return parsed.data;
};

export interface AiRuntime {
  readonly provider: LlmProvider;
  /** `false` quando a IA está desligada ou sem credenciais: chamadas falham com NOT_CONFIGURED. */
  readonly configured: boolean;
  readonly config: AiConfig;
}

/** Monta o provedor a partir da configuração. Sem chave, devolve um provedor que falha com erro explícito. */
export const createAiRuntime = (config: AiConfig, overrides: Pick<ClaudeProviderOptions, "client"> = {}): AiRuntime => {
  if (config.LLM_PROVIDER === "none") {
    return { provider: createUnconfiguredLlmProvider("A camada de IA está desligada (LLM_PROVIDER=none)"), configured: false, config };
  }
  if (config.ANTHROPIC_API_KEY === undefined && overrides.client === undefined) {
    return {
      provider: createUnconfiguredLlmProvider("Defina ANTHROPIC_API_KEY no .env para usar os recursos de IA"),
      configured: false,
      config,
    };
  }
  const provider = new ClaudeLlmProvider({
    ...(config.ANTHROPIC_API_KEY === undefined ? {} : { apiKey: config.ANTHROPIC_API_KEY }),
    ...(config.LLM_EFFORT === undefined ? {} : { effort: config.LLM_EFFORT }),
    timeoutMs: config.LLM_TIMEOUT_MS,
    ...overrides,
  });
  return { provider, configured: true, config };
};
