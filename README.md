# FlowForge

Engine open-source de orquestração e automação de workflows (estilo n8n + Airflow).

> **Status: Fase 2 — Filas & Workers.** Banco e replay, canvas e IA chegam nas fases seguintes.

## Estrutura

```
flowforge/
├── apps/
│   ├── api/              # API REST (Fastify): workflows, execuções, webhooks, Cron, DLQ
│   ├── worker/           # Worker BullMQ: executa fluxos, retry com backoff, DLQ
│   └── cli/              # CLI: valida e executa workflows JSON localmente
├── examples/             # Fluxos prontos: linear, paralelo, condicional, ciclo, HTTP
├── packages/
│   ├── shared/           # Schemas Zod + tipos: Workflow, Node, Edge, Result
│   ├── core/             # Motor de DAG: validação, ciclos, camadas paralelas, interpolação, runner
│   └── queue/            # Filas BullMQ, store de execuções no Redis, Cron, backoff e DLQ
├── docker-compose.yml    # PostgreSQL 17 + Redis 7
└── vitest.config.ts
```

## Começando

```bash
pnpm install
pnpm test            # unitários + integração (a integração é pulada se o Redis não estiver no ar)
pnpm test:unit       # só unitários, sem Redis
pnpm test:int        # só integração (Redis real + BullMQ)
pnpm test:coverage   # com cobertura (limites: 90% linhas/funções, 85% branches)
pnpm typecheck       # tsc estrito em src + testes
pnpm build           # emite dist/ de todos os pacotes (project references)
pnpm infra:up        # sobe PostgreSQL e Redis (cp .env.example .env para customizar)
pnpm demo            # build + executa o exemplo paralelo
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
pnpm api       # http://localhost:3000
pnpm worker    # rode em quantos terminais quiser: os workers dividem a fila (ambos leem o .env, se existir)
```

```
cliente ──HTTP──▶ API (Fastify) ──valida, registra, enfileira──▶ Redis (BullMQ)
   ▲               │  responde 202 em ms                          │
   │               └── Cron: Job Schedulers do BullMQ ────────────┤
   │                                                              ▼
   └──── GET /runs/:id ◀── RunStore (Redis) ◀── estado por nó ── Worker(s)
                                                                  │ falha transitória → retry c/ backoff
                                                                  └ falha definitiva / esgotou → DLQ
```

### Como a resiliência funciona

- **API desacoplada:** a API valida (schema → grafo → cron → rotas), grava a execução como `queued` com um *snapshot* do workflow e enfileira. Quem executa é o worker.
- **Checkpoint por nó:** cada transição de nó é gravada no Redis. Se um nó falha, a próxima tentativa **retoma do nó que falhou**: os nós concluídos são restaurados (`restored: true`), não reexecutados. Assim nenhuma requisição externa bem-sucedida se repete e nenhum dado é perdido.
- **Retry seletivo com exponential backoff + jitter:** só falhas transitórias (rede, timeout, HTTP 5xx, 408, 429) voltam para a fila, com atraso `min(máx, base·2^(n−1))·(1−jitter·aleatório)`. Erros definitivos (4xx, interpolação, grafo inválido) vão direto para a DLQ, sem gastar tentativas.
- **Dead Letter Queue:** falhas definitivas e tentativas esgotadas viram uma entrada na DLQ com o motivo (`RETRIES_EXHAUSTED`, `NON_RETRYABLE`, `INVALID_WORKFLOW`, `WORKFLOW_NOT_FOUND`, `INVALID_JOB`, `WORKER_ERROR`). `POST /dlq/:runId/retry` reprocessa a partir do checkpoint.
- **Workers horizontais:** vários processos consomem a mesma fila; o BullMQ entrega cada job a um worker por vez e recoloca na fila jobs de workers que morreram. No `SIGTERM`, o worker termina os jobs ativos e o que for interrompido retoma em outro worker.
- **Cron sem processo extra:** cada `trigger.cron` vira um Job Scheduler no Redis (com fuso horário), sem disparo duplicado com várias instâncias.

### Endpoints

| Método e rota | O que faz |
| --- | --- |
| `GET /health` | Saúde da API e do Redis |
| `POST /workflows` · `PUT /workflows/:id` | Valida e registra; sincroniza webhooks e agendamentos. Erros: `400 INVALID_SCHEMA`, `422 INVALID_WORKFLOW`/`INVALID_CRON`, `409 WEBHOOK_CONFLICT`/`WORKFLOW_EXISTS` |
| `GET /workflows` · `GET /workflows/:id` · `DELETE /workflows/:id` | Consulta e remoção (remove também webhooks e agendamentos) |
| `POST /workflows/:id/runs` | Execução manual `{ triggerId?, payload? }` → `202 { runId }` |
| `ANY /webhooks/<path>` | Dispara o `trigger.webhook` com `{ body, query, headers }` (sem `authorization`/`cookie`) |
| `GET /runs?workflowId=&limit=` · `GET /runs/:id` | Estado da execução e de cada nó (status, saída, erro, duração) |
| `GET /schedules` | Agendamentos Cron ativos e o próximo disparo |
| `GET /dlq` · `POST /dlq/:runId/retry` · `DELETE /dlq/:runId` | Inspeciona, reprocessa ou descarta falhas definitivas |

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
| `RUN_MAX_ATTEMPTS` | `5` | Tentativas por execução |
| `RUN_BACKOFF_BASE_MS` / `RUN_BACKOFF_MAX_MS` | `1000` / `60000` | Atraso inicial e teto do backoff |
| `RUN_BACKOFF_JITTER` | `0.2` | Fração aleatória do atraso (0 a 1) |
| `RUN_RETENTION_HOURS` | `168` | Retenção do estado das execuções no Redis (vai para o PostgreSQL na Fase 3) |
| `LOG_LEVEL` | `info` | Nível de log (pino) |

### Testes de falha simulada

`apps/worker/test/e2e.int.test.ts` sobe a API, dois workers e uma API externa HTTP instável contra um Redis real e prova que:

- uma API que cai 2× (503) se recupera com backoff, e o nó anterior **não** é chamado de novo;
- uma API fora do ar esgota as tentativas, cai na DLQ e, depois de voltar, o reprocessamento termina sem refazer o início;
- um 404 vai direto para a DLQ, com uma única tentativa;
- 40 webhooks simultâneos são divididos entre os dois workers sem perder nenhum;
- o Cron dispara execuções e some junto com o workflow.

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
| `createDefaultExecutors` | Executores nativos: gatilhos, `action.http` (`fetch` injetável, erros com `retryable`), `logic.condition`, `transform.json`, `utility.wait`. `ai.llm` chega na Fase 5. |

### Códigos de erro (`ValidationIssue`)

`DUPLICATE_NODE_ID`, `DUPLICATE_EDGE_ID`, `UNKNOWN_EDGE_ENDPOINT`, `SELF_LOOP`, `DUPLICATE_CONNECTION`,
`NO_TRIGGER`, `TRIGGER_HAS_INCOMING_EDGE`, `INVALID_SOURCE_HANDLE`, `UNREACHABLE_NODE`,
`CYCLE_DETECTED` (com `nodeIds` e `cycle`), `INVALID_REFERENCE` (`UNKNOWN_NODE` | `NOT_UPSTREAM`).

Cada problema carrega os ids envolvidos para o editor destacar nós/arestas.
