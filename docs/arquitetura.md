# Arquitetura

O FlowForge separa quem **aceita** trabalho (API) de quem **executa** (workers). Entre os dois há uma fila no Redis; o estado durável fica no PostgreSQL.

```
cliente ──HTTP──▶ API (Fastify) ──valida, registra, enfileira──▶ Redis (BullMQ)
   ▲               │  responde 202 em ms                          │
   │               └── Cron: Job Schedulers do BullMQ ────────────┤
   │                                                              ▼
   └──── GET /runs/:id ◀── PostgreSQL ◀── estado e log por nó ── Worker(s)
                                                                  │ falha transitória → retry c/ backoff
                                                                  └ falha definitiva / esgotou → DLQ
```

## Pacotes

```mermaid
flowchart LR
  web[apps/web] --> shared
  api[apps/api] --> ai & queue & db & observability
  worker[apps/worker] --> ai & queue & db & observability
  cli[apps/cli] --> core
  web --> core
  ai[packages/ai] --> core
  observability[packages/observability] --> core
  db[packages/db] --> queue
  queue[packages/queue] --> shared
  core[packages/core] --> shared[packages/shared]
```

- `core` não conhece HTTP, Redis, banco nem SDK de IA. Recebe um workflow e executores, e devolve um resultado.
- `queue` define as portas (`RunStore`, `WorkflowStore`, `RunQueue`…). `db` e o BullMQ as implementam; os testes unitários usam as versões em memória.
- `shared` é o contrato comum: os mesmos schemas Zod validam o editor, a API, os jobs na fila e a documentação OpenAPI.

## Caminho de uma execução

1. A API valida o pedido, grava a execução como `queued`, presa à versão exata do workflow, e põe um job na fila. Responde `202`.
2. Um worker pega o job, recupera o checkpoint (nós já concluídos) e executa o grafo. Cada nó começa assim que seus predecessores terminam; ramos independentes rodam em paralelo.
3. Cada transição de nó é gravada no PostgreSQL e publicada no Redis Pub/Sub, de onde chega ao editor por WebSocket.
4. No fim, a execução fica `succeeded`, volta para a fila com backoff ou vai para a Dead Letter Queue.

## Resiliência

- **API desacoplada:** a API valida (schema → grafo → cron → rotas), grava a execução como `queued`, presa à versão do workflow, e enfileira. Quem executa é o worker.
- **Checkpoint por nó:** cada transição de nó é gravada no PostgreSQL. Se um nó falha, a próxima tentativa **retoma do nó que falhou**: os nós concluídos são restaurados (`restored: true`), não reexecutados. Assim nenhuma requisição externa bem-sucedida se repete e nenhum dado é perdido.
- **Retry seletivo com exponential backoff + jitter:** só falhas transitórias (rede, timeout, HTTP 5xx, 408, 429) voltam para a fila, com atraso `min(máx, base·2^(n−1))·(1−jitter·aleatório)`. Erros definitivos (4xx, interpolação, grafo inválido) vão direto para a DLQ, sem gastar tentativas.
- **Dead Letter Queue:** falhas definitivas e tentativas esgotadas viram uma entrada na DLQ com o motivo (`RETRIES_EXHAUSTED`, `NON_RETRYABLE`, `INVALID_WORKFLOW`, `WORKFLOW_NOT_FOUND`, `INVALID_JOB`, `WORKER_ERROR`). `POST /dlq/:runId/retry` reprocessa a partir do checkpoint.
- **Workers horizontais:** vários processos consomem a mesma fila; o BullMQ entrega cada job a um worker por vez e recoloca na fila jobs de workers que morreram. No `SIGTERM`, o worker termina os jobs ativos e o que for interrompido retoma em outro worker.
- **Cron sem processo extra:** cada `trigger.cron` vira um Job Scheduler no Redis (com fuso horário), sem disparo duplicado com várias instâncias.

## Persistência e versões

```
workflows ──< workflow_versions ──< runs ──< run_nodes          (estado atual de cada nó)
    │                                  └──< node_executions    (log imutável de cada tentativa)
    └──< webhook_routes
```

- **Versionamento:** todo `POST`/`PUT` cria uma versão nova e imutável, numerada pelo servidor. Gravações simultâneas do mesmo workflow são serializadas por uma trava no PostgreSQL, então duas versões nunca recebem o mesmo número.
- **Rollback de um clique:** `POST /workflows/:id/rollback { "version": 2 }` cria a v(N+1) com o conteúdo da v2. O histórico nunca é reescrito.
- **Exclusão lógica:** `DELETE` libera as rotas e os agendamentos, mas versões e execuções continuam consultáveis.
- **Execução amarrada à versão:** cada execução referencia a versão exata que rodou (chave estrangeira), sem duplicar o JSON.
- **Logs completos por nó:** cada tentativa de cada nó grava a entrada efetiva (config com as variáveis resolvidas), a saída ou o erro, o horário e a duração.
- **Rotas de webhook únicas no banco:** a chave primária `(método, path)` impede que dois workflows registrem a mesma rota, mesmo com várias APIs rodando.

## Time-Travel Replay

Se o passo 4 quebrou por erro de configuração: corrija o nó (`PUT`, que gera uma nova versão) e peça o replay a partir dele.

```bash
curl -X PUT localhost:3000/workflows/pedidos -H 'content-type: application/json' -d @pedidos-corrigido.json
curl -X POST localhost:3000/runs/<runId>/replay -H 'content-type: application/json' -d '{"fromNodeId": "notificar"}'
# → 202 { runId, replayOf, workflowVersion: 2, reused: ["start", "buscar"], rerun: ["notificar", "resumo"] }
```

A nova execução reaproveita as saídas gravadas de tudo que não depende do nó escolhido, incluindo ramos paralelos e as decisões dos IF/ELSE. Reexecuta só o nó e seus descendentes, com o mesmo payload de entrada. Use `"version": 1` para repetir numa versão específica. Se faltarem dados de algum nó anterior (porque ele falhou ou nem rodou), a API recusa com `422 MISSING_UPSTREAM_DATA` e lista esses nós.

## Motor de grafos (`@flowforge/core`)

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

## Schemas (`@flowforge/shared`)

- `WorkflowSchema` — `{ id, name, version, description?, nodes[], edges[] }`.
- `NodeSchema` — união discriminada por `type`, com `config` validado por tipo:
  `trigger.manual`, `trigger.webhook`, `trigger.cron`, `action.http`, `logic.condition`, `transform.json`, `ai.llm`, `utility.wait`.
- `EdgeSchema` — `{ id, source, target, sourceHandle? }` (`"true"`/`"false"` para condições).
- `parseWorkflow(input)` — parse sem exceção, retorna `Result<Workflow, SchemaIssue[]>`.

O schema valida a **forma**; as regras de **grafo** ficam no core.

## Decisões

| Decisão | Motivo | Custo aceito |
| --- | --- | --- |
| O job carrega só ids; o estado fica no PostgreSQL | Uma fonte da verdade, e a fila pode ser recriada | Uma leitura a mais no início de cada tentativa |
| Retry é o do job inteiro, retomando do checkpoint | Sobrevive à queda do worker entre dois nós | Um nó interrompido no meio roda de novo: efeitos externos precisam ser idempotentes |
| DLQ é uma fila sem consumidor | Inspecionar e reprocessar por id, sem infraestrutura nova | Entradas ficam até alguém tratar |
| Tempo real é "melhor esforço" | Uma falha no Pub/Sub nunca atrasa uma execução | O editor se ressincroniza pelo REST ao reconectar |
| Ids de workflow e execução não viram rótulo de métrica | O número de séries não cresce com o uso | O detalhe por workflow vem do banco (`GET /workflows/:id/metrics`) |
| Tracing manual, sem interceptar bibliotecas | O trace mostra o domínio (tentativa, nó), sem depender da ordem de importação | Consultas SQL e comandos Redis não aparecem como spans |
