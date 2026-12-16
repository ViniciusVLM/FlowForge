# FlowForge

Engine open-source de orquestração e automação de workflows (estilo n8n + Airflow).

> **Status: Fase 6 (parte 1) — Observabilidade.** Logs, health checks e métricas prontos; tracing e documentação completa vêm na parte 2.

## Estrutura

```
flowforge/
├── apps/
│   ├── web/              # Editor visual (React + Vite + Tailwind + React Flow) com execução ao vivo
│   ├── api/              # API REST (Fastify): workflows, execuções, webhooks, Cron, DLQ
│   ├── worker/           # Worker BullMQ: executa fluxos, retry com backoff, DLQ
│   └── cli/              # CLI: valida e executa workflows JSON localmente
├── examples/             # Fluxos prontos: linear, paralelo, condicional, ciclo, HTTP
├── packages/
│   ├── shared/           # Schemas Zod + tipos: Workflow, Node, Edge, Result
│   ├── core/             # Motor de DAG: validação, ciclos, camadas paralelas, interpolação, runner, replay
│   ├── ai/               # Provedor Claude (SDK oficial), nó ai.llm e Prompt-to-Workflow
│   ├── observability/    # Logs sem segredos, health checks e métricas Prometheus
│   ├── queue/            # Filas BullMQ, Cron, backoff, DLQ e as portas (interfaces) de persistência
│   └── db/               # PostgreSQL (Drizzle): workflows versionados, execuções, logs por nó, métricas
├── infra/                # Configuração do Prometheus e painel do Grafana
├── docker-compose.yml    # PostgreSQL 17 + Redis 7 (+ Prometheus e Grafana, opcionais)
└── vitest.config.ts
```

## Começando

```bash
pnpm install
pnpm test            # unitários + integração (a integração é pulada se o Redis não estiver no ar)
pnpm test:unit       # só unitários, sem Redis
pnpm test:int        # só integração (Redis + PostgreSQL reais; cada suíte cria e apaga um banco próprio)
pnpm test:coverage   # com cobertura (limites: 90% linhas/funções, 85% branches)
pnpm typecheck       # tsc estrito em src + testes
pnpm build           # emite dist/ de todos os pacotes (project references)
pnpm infra:up        # sobe PostgreSQL e Redis (cp .env.example .env para customizar)
pnpm infra:obs       # idem, com Prometheus e Grafana
pnpm demo            # build + executa o exemplo paralelo
pnpm web             # editor visual em http://localhost:5173 (precisa de pnpm api e pnpm worker)
```

## CLI

```bash
pnpm build
pnpm flowforge validate examples/cycle.json
pnpm flowforge run examples/parallel.json
pnpm flowforge run examples/conditional.json --payload '{"produto":"Teclado","preco":650}' --verbose
pnpm flowforge run examples/linear.json --payload-file pedido.json --json
```

| Opção | Descrição |
| --- | --- |
| `--trigger <id>` | Gatilho inicial (obrigatório se houver mais de um) |
| `--payload <json>` / `--payload-file <arq>` | Payload do gatilho |
| `--concurrency <n>` | Máximo de nós em paralelo |
| `--verbose` | Mostra a saída de cada nó |
| `--json` | Imprime só o `RunResult` em JSON |

Códigos de saída: `0` sucesso, `1` workflow inválido ou execução com falha, `2` uso incorreto. `Ctrl+C` cancela a execução de forma cooperativa.

Requisitos: Node ≥ 22, pnpm 10, Docker.

## Fase 2: execução assíncrona (API + filas + workers)

```bash
pnpm infra:up && pnpm build
pnpm api       # http://localhost:3000 (aplica as migrações do banco ao subir)
pnpm worker    # rode em quantos terminais quiser: os workers dividem a fila (ambos leem o .env, se existir)
```

```
cliente ──HTTP──▶ API (Fastify) ──valida, registra, enfileira──▶ Redis (BullMQ)
   ▲               │  responde 202 em ms                          │
   │               └── Cron: Job Schedulers do BullMQ ────────────┤
   │                                                              ▼
   └──── GET /runs/:id ◀── PostgreSQL ◀── estado e log por nó ── Worker(s)
                                                                  │ falha transitória → retry c/ backoff
                                                                  └ falha definitiva / esgotou → DLQ
```

### Como a resiliência funciona

- **API desacoplada:** a API valida (schema → grafo → cron → rotas), grava a execução como `queued` com um *snapshot* do workflow e enfileira. Quem executa é o worker.
- **Checkpoint por nó:** cada transição de nó é gravada no PostgreSQL. Se um nó falha, a próxima tentativa **retoma do nó que falhou**: os nós concluídos são restaurados (`restored: true`), não reexecutados. Assim nenhuma requisição externa bem-sucedida se repete e nenhum dado é perdido.
- **Retry seletivo com exponential backoff + jitter:** só falhas transitórias (rede, timeout, HTTP 5xx, 408, 429) voltam para a fila, com atraso `min(máx, base·2^(n−1))·(1−jitter·aleatório)`. Erros definitivos (4xx, interpolação, grafo inválido) vão direto para a DLQ, sem gastar tentativas.
- **Dead Letter Queue:** falhas definitivas e tentativas esgotadas viram uma entrada na DLQ com o motivo (`RETRIES_EXHAUSTED`, `NON_RETRYABLE`, `INVALID_WORKFLOW`, `WORKFLOW_NOT_FOUND`, `INVALID_JOB`, `WORKER_ERROR`). `POST /dlq/:runId/retry` reprocessa a partir do checkpoint.
- **Workers horizontais:** vários processos consomem a mesma fila; o BullMQ entrega cada job a um worker por vez e recoloca na fila jobs de workers que morreram. No `SIGTERM`, o worker termina os jobs ativos e o que for interrompido retoma em outro worker.
- **Cron sem processo extra:** cada `trigger.cron` vira um Job Scheduler no Redis (com fuso horário), sem disparo duplicado com várias instâncias.

### Endpoints

| Método e rota | O que faz |
| --- | --- |
| `GET /health/live` · `GET /health/ready` · `GET /health` | Saúde da API, do Redis e do PostgreSQL (Fase 6) |
| `GET /metrics` | Métricas Prometheus (Fase 6) |
| `POST /workflows` · `PUT /workflows/:id` | Valida e registra; sincroniza webhooks e agendamentos. Erros: `400 INVALID_SCHEMA`, `422 INVALID_WORKFLOW`/`INVALID_CRON`, `409 WEBHOOK_CONFLICT`/`WORKFLOW_EXISTS` |
| `GET /workflows` · `GET /workflows/:id` · `DELETE /workflows/:id` | Consulta e remoção (remove também webhooks e agendamentos) |
| `POST /workflows/:id/runs` | Execução manual `{ triggerId?, payload? }` → `202 { runId }` |
| `ANY /webhooks/<path>` | Dispara o `trigger.webhook` com `{ body, query, headers }` (sem `authorization`/`cookie`) |
| `GET /runs?workflowId=&limit=` · `GET /runs/:id` | Estado da execução e de cada nó (status, saída, erro, duração) |
| `GET /schedules` | Agendamentos Cron ativos e o próximo disparo |
| `GET /dlq` · `POST /dlq/:runId/retry` · `DELETE /dlq/:runId` | Inspeciona, reprocessa ou descarta falhas definitivas |
| `GET /ws` (WebSocket) | Tempo real: assine `workflow:<id>`, `run:<id>` ou `*` (Fase 4) |

```bash
curl -X POST localhost:3000/workflows -H 'content-type: application/json' -d @meu-fluxo.json
curl -X POST localhost:3000/webhooks/pedidos -H 'content-type: application/json' -d '{"id": 42}'
curl localhost:3000/runs/<runId>
```

### Configuração (variáveis de ambiente)

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `REDIS_URL` | `redis://localhost:6379` | Conexão Redis |
| `FLOWFORGE_PREFIX` | `flowforge` | Prefixo das chaves (isola ambientes) |
| `API_HOST` / `API_PORT` | `127.0.0.1` / `3000` | Endereço da API (use `0.0.0.0` em container para expor na rede) |
| `WORKER_CONCURRENCY` | `5` | Execuções simultâneas por worker |
| `WORKER_HTTP_HOST` / `WORKER_HTTP_PORT` | `127.0.0.1` / `9464` | Health checks e métricas do worker (usa a próxima porta livre se estiver ocupada) |
| `RUN_MAX_ATTEMPTS` | `5` | Tentativas por execução |
| `RUN_BACKOFF_BASE_MS` / `RUN_BACKOFF_MAX_MS` | `1000` / `60000` | Atraso inicial e teto do backoff |
| `RUN_BACKOFF_JITTER` | `0.2` | Fração aleatória do atraso (0 a 1) |
| `DATABASE_URL` | `postgresql://flowforge:flowforge@localhost:5432/flowforge` | Conexão PostgreSQL |
| `DATABASE_POOL_MAX` | `10` | Conexões do pool por processo |
| `LOG_LEVEL` | `info` | Nível de log (pino) |

## Fase 3: banco, versionamento e Time-Travel Replay

```
workflows ──< workflow_versions ──< runs ──< run_nodes          (estado atual de cada nó)
    │                                  └──< node_executions    (log imutável de cada tentativa)
    └──< webhook_routes
```

- **Versionamento:** todo `POST`/`PUT` cria uma versão nova e imutável, numerada pelo servidor. Gravações simultâneas são serializadas (`SELECT … FOR UPDATE`), então duas versões nunca recebem o mesmo número.
- **Rollback de um clique:** `POST /workflows/:id/rollback { "version": 2 }` cria a v(N+1) com o conteúdo da v2. O histórico nunca é reescrito.
- **Exclusão lógica:** `DELETE` libera as rotas e os agendamentos, mas versões e execuções continuam consultáveis.
- **Execução amarrada à versão:** cada execução referencia a versão exata que rodou (chave estrangeira), sem duplicar o JSON.
- **Logs completos por nó:** cada tentativa de cada nó grava a entrada efetiva (config com as variáveis resolvidas), a saída ou o erro, o horário e a duração.
- **Rotas de webhook únicas no banco:** a chave primária `(método, path)` impede que dois workflows registrem a mesma rota, mesmo com várias APIs rodando.

### Time-Travel Replay parcial

Se o passo 4 quebrou por erro de configuração: corrija o nó (`PUT`, que gera uma nova versão) e peça o replay a partir dele.

```bash
curl -X PUT localhost:3000/workflows/pedidos -H 'content-type: application/json' -d @pedidos-corrigido.json
curl -X POST localhost:3000/runs/<runId>/replay -H 'content-type: application/json' -d '{"fromNodeId": "notificar"}'
# → 202 { runId, replayOf, workflowVersion: 2, reused: ["start", "buscar"], rerun: ["notificar", "resumo"] }
```

A nova execução reaproveita as saídas gravadas de tudo que não depende do nó escolhido, incluindo ramos paralelos e as decisões dos IF/ELSE. Reexecuta só o nó e seus descendentes, com o mesmo payload de entrada. Use `"version": 1` para repetir numa versão específica. Se faltarem dados de algum nó anterior (porque ele falhou ou nem rodou), a API recusa com `422 MISSING_UPSTREAM_DATA` e lista esses nós.

### Novos endpoints

| Método e rota | O que faz |
| --- | --- |
| `GET /workflows/:id/versions` · `GET /workflows/:id/versions/:v` | Histórico de versões e o conteúdo de uma versão |
| `POST /workflows/:id/rollback` | Restaura uma versão antiga como versão nova |
| `POST /runs/:id/replay` | Replay parcial `{ fromNodeId, version? }` |
| `GET /runs/:id/executions?nodeId=` | Log de entrada/saída de cada tentativa |
| `GET /workflows/:id/metrics?days=7` | Execuções por status, taxa de falha, duração (média, p50, p95) e latência por nó (média, p95) |

### Banco de dados

```bash
pnpm db:migrate    # aplica as migrações (a API também aplica ao subir)
pnpm db:generate   # gera uma nova migração após alterar packages/db/src/schema.ts
```

### Testes de falha simulada

`apps/worker/test/e2e.int.test.ts` sobe a API, dois workers e uma API externa HTTP instável contra Redis e PostgreSQL reais e prova que:

- uma API que cai 2× (503) se recupera com backoff, e o nó anterior **não** é chamado de novo;
- uma API fora do ar esgota as tentativas, cai na DLQ e, depois de voltar, o reprocessamento termina sem refazer o início;
- um 404 vai direto para a DLQ, com uma única tentativa;
- 40 webhooks simultâneos são divididos entre os dois workers sem perder nenhum;
- o Cron dispara execuções e some junto com o workflow;
- um nó com URL errada falha (404); depois da correção, numa nova versão, o replay a partir dele termina sem chamar de novo os passos anteriores. Os logs por tentativa e as métricas refletem as duas execuções;
- um cliente WebSocket acompanha cada passo enquanto o worker executa, com os status `queued → running → succeeded` na ordem.

## Fase 4: editor visual com execução ao vivo

```bash
pnpm infra:up && pnpm build
pnpm api        # terminal 1
pnpm worker     # terminal 2
pnpm web        # terminal 3 → http://localhost:5173
```

O Vite repassa `/api/*` (inclusive o WebSocket) para a API em `127.0.0.1:3000`, então o navegador fala com uma origem só e não há CORS. Para outra porta, use `FLOWFORGE_API_URL=http://127.0.0.1:4000 pnpm web`.

**No editor:**
- Arraste passos da paleta (ou clique neles) e conecte as saídas às entradas. A condição tem duas saídas, Sim e Não. Conexões que fechariam um ciclo, ou que chegam em um gatilho, são recusadas ainda durante o arraste.
- A validação roda a cada mudança com as mesmas regras do servidor: o schema Zod compartilhado e o motor de DAG (ciclos, passos soltos, handles da condição). Problemas aparecem no passo e no topo.
- "Organizar" alinha o grafo em colunas, uma por etapa do plano de execução. Passos da mesma coluna rodam em paralelo.
- Salvar cria uma nova versão. A aba Versões mostra o histórico e restaura qualquer versão (como uma versão nova).
- Executar mostra cada passo acontecendo no canvas: o passo em execução brilha, as arestas por onde os dados estão passando se movem e os ramos ignorados apagam. Clique em um passo para ver a entrada, a saída ou o erro de cada execução.
- "Reexecutar a partir daqui" faz o Time-Travel Replay: corrija o passo, salve e reexecute sem repetir o que já deu certo.
- Execuções disparadas por fora (webhook, Cron, outra aba) também aparecem ao vivo no canvas de quem está com o workflow aberto.
- "Abrir exemplo" carrega um fluxo de aprovação de pedido que roda sem nenhuma API externa: ramos paralelos com esperas, uma condição e dois desfechos.

**Como o tempo real funciona:**

```
Worker ──eventos de nó + status──▶ Redis Pub/Sub (<prefix>:live) ──▶ cada API ──WebSocket /ws──▶ navegador
```

- O worker publica cada evento do runner (passo iniciou, concluiu, falhou, foi ignorado ou reaproveitado). Toda mudança de status de uma execução também é publicada, pelo decorador `withLiveUpdates` do RunStore.
- Cada instância da API assina o canal e entrega a cada conexão só os canais que ela pediu. Com várias APIs atrás de um balanceador, todas recebem tudo.
- O tempo real é "melhor esforço": se uma mensagem se perde, a execução não é afetada. O navegador reconecta com backoff, reassina os canais e se ressincroniza pelo REST, ficando com o estado mais avançado de cada passo.
- As mensagens do cliente são validadas com Zod (canal com formato fixo, até 50 canais por conexão, 16 KB por mensagem). Conexões que não respondem ao ping são encerradas.

## Fase 5: camada de IA

```bash
cp .env.example .env   # e preencha ANTHROPIC_API_KEY
pnpm build && pnpm api && pnpm worker && pnpm web
```

Sem `ANTHROPIC_API_KEY`, tudo continua funcionando: a API responde `503 AI_NOT_CONFIGURED` em `/ai/*`, o botão "Gerar com IA" fica desabilitado e o nó `ai.llm` falha com erro explícito (`NOT_CONFIGURED`, sem retry).

**Nó `ai.llm`** (`{ model, prompt, systemPrompt?, maxTokens?, outputSchema? }`)
- `prompt` e `systemPrompt` aceitam `{{id_do_no.campo}}`; objetos viram JSON.
- Saída: `{ text, data?, model, provider, stopReason, usage }`. Com `outputSchema` (JSON Schema), a API usa saída estruturada e o JSON chega em `data`, pronto para condições e transformações (`{{classificar.data.urgente}} == true`).
- Falhas transitórias do provedor (429, sobrecarga, 5xx, rede, timeout) são `retryable` e usam o retry com backoff e a DLQ da Fase 2. Chave inválida, recusa do modelo, resposta truncada e JSON inválido são definitivas.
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

## Fase 6: observabilidade

### Logs

API e worker escrevem JSON (pino) na saída padrão. Cada requisição recebe um `requestId` (ou aproveita o `x-request-id` do cliente), que volta na resposta, viaja no job e aparece em cada linha do worker, junto de `runId`, `jobId`, `workflowId` e `attempt`. Para seguir um pedido do HTTP até o nó que falhou, filtre por um único valor:

```bash
pnpm worker | grep pedido-42
```

- Com `LOG_LEVEL=debug`, cada nó concluído também vira uma linha. Entradas e saídas nunca vão para o log: ficam em `GET /runs/:id/executions`.
- Execuções do Cron não têm `requestId`; use o `runId`.
- Segredos são ocultados: campos como `authorization`, `apiKey` e `password`, credenciais em URLs, tokens `Bearer`, chaves `sk-…` e os valores da query string das requisições. É uma rede de segurança por nome e formato: um segredo em texto livre, sem formato reconhecível, não é detectado.

### Health checks

| Rota | API | Worker | Significado |
| --- | --- | --- | --- |
| `/health/live` | sim | sim | O processo responde. Use para decidir reiniciar. |
| `/health/ready` | sim | sim | Redis, PostgreSQL (e, no worker, o consumo da fila) estão ok. Responde `503` se algo falhar. Use para decidir enviar carga. |
| `/health` | sim | não | Versão resumida de `/health/ready`. |

O worker atende em `http://127.0.0.1:9464`. Se a porta estiver ocupada (vários workers na mesma máquina), ele usa a próxima livre e registra qual foi no log.

### Métricas

`GET /metrics` no formato Prometheus, na API e em cada worker:

| Métrica | Origem | Rótulos |
| --- | --- | --- |
| `flowforge_http_request_duration_seconds` | API | `method`, `route`, `status_code` |
| `flowforge_runs_enqueued_total` | API | `trigger_kind` |
| `flowforge_queue_jobs` | API | `queue` (`runs`, `dead-letter`), `state` |
| `flowforge_run_attempt_duration_seconds` | worker | `outcome` (`succeeded`, `retrying`, `dead_lettered`, `error`) |
| `flowforge_runs_finished_total` | worker | `status`, `trigger_kind` |
| `flowforge_run_queue_wait_seconds` | worker | |
| `flowforge_node_duration_seconds` | worker | `node_type`, `status` |
| `flowforge_dead_letters_total` | worker | `reason` |
| `flowforge_llm_request_duration_seconds` | ambos | `provider`, `outcome` |
| `flowforge_llm_tokens_total` | ambos | `provider`, `model`, `direction` |

Ids de workflow e de execução não viram rótulo, para o número de séries não crescer sem limite. Os números por workflow estão em `GET /workflows/:id/metrics`.

Para ver o painel pronto:

```bash
pnpm infra:obs       # sobe também Prometheus (http://localhost:9090) e Grafana (http://localhost:3001)
```

O Grafana abre direto no painel, sem login, em modo leitura. Para editar, entre como `admin` com a senha de `GRAFANA_PASSWORD` (padrão `flowforge`). No Linux, inicie a API com `API_HOST=0.0.0.0` e o worker com `WORKER_HTTP_HOST=0.0.0.0` para o Prometheus alcançá-los de dentro do Docker.

`/metrics` e `/health` não têm autenticação. Ao expor a API na internet, bloqueie essas rotas no proxy.

## `@flowforge/shared`

- `WorkflowSchema` — `{ id, name, version, description?, nodes[], edges[] }`.
- `NodeSchema` — união discriminada por `type`, com `config` validado por tipo:
  `trigger.manual`, `trigger.webhook`, `trigger.cron`, `action.http`, `logic.condition`, `transform.json`, `ai.llm`, `utility.wait`.
- `EdgeSchema` — `{ id, source, target, sourceHandle? }` (`"true"`/`"false"` para condições).
- `parseWorkflow(input)` — parse sem exceção, retorna `Result<Workflow, SchemaIssue[]>`.

O schema valida a **forma**; as regras de **grafo** ficam no core.

## `@flowforge/core`

```ts
import { parseWorkflow } from "@flowforge/shared";
import { validateWorkflow, resolveSkippedNodes, interpolate } from "@flowforge/core";

const parsed = parseWorkflow(json);
if (!parsed.ok) return reply.status(400).send(parsed.error);

const plan = validateWorkflow(parsed.value);
if (!plan.ok) return reply.status(422).send(plan.error); // ValidationIssue[] tipados

plan.value.layers; // [["start"], ["a", "b"], ["merge"]] — cada camada roda em paralelo
```

| Função | O que faz |
| --- | --- |
| `validateWorkflow` / `assertValidWorkflow` | Valida e gera o `ExecutionPlan` (camadas, ordem, gatilhos). Coleta todos os problemas de uma vez. |
| `topologicalLayers` | Kahn em camadas, O(V+E), determinístico. Em ciclo, retorna os nós envolvidos (Tarjan) e um ciclo concreto. |
| `resolveSkippedNodes` | Dado o resultado das condições, calcula os nós pulados (junção OR na convergência). |
| `interpolate` / `extractReferences` | Resolve `{{nodeId.caminho}}`; template único preserva o tipo. |
| `executeWorkflow` | Runner: agenda cada nó assim que suas dependências terminam (ramos independentes em paralelo), pula ramos inativos de IF/ELSE, emite eventos por nó e aplica fail-fast. Com `checkpoint`, retoma uma execução sem reexecutar os nós já concluídos. |
| `evaluateCondition` | Avaliador seguro (sem `eval`) de `==`, `!=`, `>`, `>=`, `<`, `<=`, `&&`, `\|\|`, `!` e parênteses, com tipagem estrita. |
| `createDefaultExecutors` | Executores nativos: gatilhos, `action.http` (`fetch` injetável, erros com `retryable`), `logic.condition`, `transform.json`, `utility.wait` e, com um provedor de LLM, `ai.llm`. |

### Códigos de erro (`ValidationIssue`)

`DUPLICATE_NODE_ID`, `DUPLICATE_EDGE_ID`, `UNKNOWN_EDGE_ENDPOINT`, `SELF_LOOP`, `DUPLICATE_CONNECTION`,
`NO_TRIGGER`, `TRIGGER_HAS_INCOMING_EDGE`, `INVALID_SOURCE_HANDLE`, `UNREACHABLE_NODE`,
`CYCLE_DETECTED` (com `nodeIds` e `cycle`), `INVALID_REFERENCE` (`UNKNOWN_NODE` | `NOT_UPSTREAM`).

Cada problema carrega os ids envolvidos para o editor destacar nós/arestas.
