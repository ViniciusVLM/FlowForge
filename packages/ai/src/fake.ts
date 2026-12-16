import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from "@flowforge/core";

export type FakeReply = string | Partial<LlmResponse> | LlmError | ((request: LlmRequest) => string | Partial<LlmResponse>);

/**
 * Provedor determinístico para testes e demonstrações offline: devolve as
 * respostas roteirizadas em ordem (a última se repete) e registra cada chamada.
 * Nunca faz chamadas de rede.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly name = "fake";
  readonly calls: LlmRequest[] = [];
  private index = 0;

  constructor(private readonly replies: readonly FakeReply[]) {
    if (replies.length === 0) throw new Error("FakeLlmProvider precisa de pelo menos uma resposta");
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push(request);
    if (request.signal?.aborted === true) throw new LlmError("CANCELLED", "Chamada ao modelo cancelada");
    const reply = this.replies[Math.min(this.index, this.replies.length - 1)] as FakeReply;
    this.index += 1;
    if (reply instanceof LlmError) throw reply;
    const resolved = typeof reply === "function" ? reply(request) : reply;
    const partial: Partial<LlmResponse> = typeof resolved === "string" ? { text: resolved } : resolved;
    return {
      text: partial.text ?? "",
      model: partial.model ?? request.model,
      stopReason: partial.stopReason ?? "end_turn",
      usage: partial.usage ?? { inputTokens: 10, outputTokens: 5 },
      ...(partial.warnings === undefined ? {} : { warnings: partial.warnings }),
    };
  }
}
