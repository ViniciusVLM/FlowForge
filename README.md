# FlowForge

Engine open-source de orquestração e automação de workflows (estilo n8n + Airflow).

> **Status: Fase 1 — Core & Grafos.** Filas, banco, canvas e IA chegam nas fases seguintes.

## Estrutura

```
flowforge/
├── apps/                 # (Fases 2+) web, api, worker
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
```

Requisitos: Node ≥ 22, pnpm 10, Docker.

## `@flowforge/shared`

- `WorkflowSchema` — `{ id, name, version, description?, nodes[], edges[] }`.
- `NodeSchema` — união discriminada por `type`, com `config` validado por tipo:
  `trigger.manual`, `trigger.webhook`, `trigger.cron`, `action.http`, `logic.condition`, `transform.json`, `ai.llm`.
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

### Códigos de erro (`ValidationIssue`)

`DUPLICATE_NODE_ID`, `DUPLICATE_EDGE_ID`, `UNKNOWN_EDGE_ENDPOINT`, `SELF_LOOP`, `DUPLICATE_CONNECTION`,
`NO_TRIGGER`, `TRIGGER_HAS_INCOMING_EDGE`, `INVALID_SOURCE_HANDLE`, `UNREACHABLE_NODE`,
`CYCLE_DETECTED` (com `nodeIds` e `cycle`), `INVALID_REFERENCE` (`UNKNOWN_NODE` | `NOT_UPSTREAM`).

Cada problema carrega os ids envolvidos para o editor destacar nós/arestas.
