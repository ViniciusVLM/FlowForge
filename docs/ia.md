# Camada de IA

```bash
cp .env.example .env   # e preencha ANTHROPIC_API_KEY
pnpm build && pnpm api && pnpm worker && pnpm web
```

Sem `ANTHROPIC_API_KEY`, tudo continua funcionando: a API responde `503 AI_NOT_CONFIGURED` em `/ai/*`, o botão "Gerar com IA" fica desabilitado e o nó `ai.llm` falha com erro explícito (`NOT_CONFIGURED`, sem retry).

**Nó `ai.llm`** (`{ model, prompt, systemPrompt?, maxTokens?, outputSchema? }`)
- `prompt` e `systemPrompt` aceitam `{{id_do_no.campo}}`; objetos viram JSON.
- Saída: `{ text, data?, model, provider, stopReason, usage }`. Com `outputSchema` (JSON Schema), a API usa saída estruturada e o JSON chega em `data`, pronto para condições e transformações (`{{classificar.data.urgente}} == true`).
- Falhas transitórias do provedor (429, sobrecarga, 5xx, rede, timeout) são `retryable` e usam o retry com backoff e a DLQ. Chave inválida, recusa do modelo, resposta truncada e JSON inválido são definitivas.
- `temperature` continua aceita no schema por compatibilidade, mas não é enviada: a API atual da Claude removeu os parâmetros de amostragem. A saída do nó traz um aviso em `warnings`.

**Prompt-to-Workflow** (`POST /ai/workflows/generate { prompt, model? }`)
- O modelo recebe o catálogo de nós e as regras do grafo e devolve o JSON. A resposta passa pelas mesmas barreiras de um workflow enviado à API: schema Zod do `@flowforge/shared` e `validateWorkflow` do core (ciclos, handles da condição, referências a ancestrais, nós soltos).
- Se algo falhar, os problemas exatos (com códigos e caminhos) voltam ao modelo para correção, até 3 tentativas. Depois disso a API responde `422 GENERATION_FAILED` com o histórico.
- O resultado não é salvo: o editor abre o rascunho no canvas, já organizado em colunas, para revisão. Se o id já existir, ganha sufixo (`_2`, `_3`…).
- `GET /ai/status` diz se a IA está ativa e qual modelo usa.

**Provedor** (`@flowforge/ai`)
- `LlmProvider` é uma porta definida no core; o motor não depende de SDK nenhum.
- `ClaudeLlmProvider` usa o SDK oficial `@anthropic-ai/sdk` com `claude-opus-5-5` por padrão, saída estruturada para `outputSchema` e fallback no servidor quando o modelo recusa por política (`server-side-fallback`, desligável com `refusalFallback: false`). Erros do SDK viram `LlmError` com código estável.
- `FakeLlmProvider` roteiriza respostas para testes e demonstrações offline. Nenhum teste chama a API de verdade.

| Variável | Padrão | Uso |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | (vazia) | Chave da API da Claude. Sem ela, a IA fica desligada. |
| `LLM_PROVIDER` | `anthropic` | `none` desliga a IA explicitamente. |
| `LLM_MODEL` | `claude-opus-5-5` | Modelo do Prompt-to-Workflow. O nó `ai.llm` usa o modelo da própria configuração. |
| `LLM_EFFORT` | (do modelo) | `low`, `medium`, `high`, `xhigh` ou `max`. |
| `LLM_MAX_TOKENS` | `4096` | `maxTokens` do nó `ai.llm` quando ele não define um. |
| `LLM_TIMEOUT_MS` | `600000` | Timeout por chamada ao modelo. |
