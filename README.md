# FlowForge

Engine open-source de orquestração e automação de workflows (estilo n8n + Airflow).

> **Status: Fase 1 — Core & Grafos.** Filas, banco, canvas e IA chegam nas fases seguintes.

## Estrutura

```
flowforge/
├── apps/
│   └── cli/              # CLI: valida e executa workflows JSON localmente
├── examples/             # Fluxos prontos: linear, paralelo, condicional, ciclo, HTTP
├── packages/
│   ├── shared/           # Schemas Zod + tipos: Workflow, Node, Edge, Result
│   └── core/             # Motor de DAG: validação, ciclos, camadas paralelas, interpolação
├── docker-compose.yml    # PostgreSQL 17 + Redis 7
└── vitest.config.ts
```

## Começando

```bash
pnpm install
pnpm test            # suíte unitária
pnpm test:coverage   # com cobertura (limites: 90% linhas/funções, 85% branches)
pnpm typecheck       # tsc estrito em src + testes
pnpm build           # emite dist/ de shared e core (project references)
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
| `executeWorkflow` | Runner: agenda cada nó assim que suas dependências terminam (ramos independentes em paralelo), pula ramos inativos de IF/ELSE, emite eventos por nó e aplica fail-fast. |
| `evaluateCondition` | Avaliador seguro (sem `eval`) de `==`, `!=`, `>`, `>=`, `<`, `<=`, `&&`, `\|\|`, `!` e parênteses, com tipagem estrita. |
| `createDefaultExecutors` | Executores nativos: gatilhos, `action.http` (`fetch` injetável, erros com `retryable`), `logic.condition`, `transform.json`, `utility.wait`. `ai.llm` chega na Fase 5. |

### Códigos de erro (`ValidationIssue`)

`DUPLICATE_NODE_ID`, `DUPLICATE_EDGE_ID`, `UNKNOWN_EDGE_ENDPOINT`, `SELF_LOOP`, `DUPLICATE_CONNECTION`,
`NO_TRIGGER`, `TRIGGER_HAS_INCOMING_EDGE`, `INVALID_SOURCE_HANDLE`, `UNREACHABLE_NODE`,
`CYCLE_DETECTED` (com `nodeIds` e `cycle`), `INVALID_REFERENCE` (`UNKNOWN_NODE` | `NOT_UPSTREAM`).

Cada problema carrega os ids envolvidos para o editor destacar nós/arestas.
