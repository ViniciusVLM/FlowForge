# FlowForge

Engine open-source de orquestração e automação de workflows, no espírito do n8n e do Airflow: desenhe o fluxo num canvas, execute em workers distribuídos e reexecute a partir de qualquer passo.

![Execução ao vivo no editor do FlowForge: os passos acendem conforme o worker executa, com os ramos paralelos rodando juntos](docs/media/execucao-ao-vivo.gif)

- **Editor visual** com validação a cada mudança e execução ao vivo no canvas.
- **Motor de DAG** com detecção de ciclos, ramos paralelos e condições.
- **Execução resiliente:** fila, retry com backoff que retoma do passo que falhou, Dead Letter Queue, webhooks e Cron.
- **Time-Travel Replay:** corrija um passo e reexecute só dali em diante, com os dados da execução anterior.
- **Versionamento:** cada gravação é uma versão imutável, com rollback.
- **IA:** nó de LLM dentro do fluxo e geração de workflows a partir de texto.
- **Observabilidade:** logs correlacionados, métricas Prometheus, traces OpenTelemetry e painel Grafana pronto.

## Em ação

### Editor visual

Paleta de passos à esquerda, canvas no centro e, à direita, o plano de execução calculado pelo motor de DAG (passos na mesma etapa rodam em paralelo).

![Editor com o fluxo de aprovação de pedido e o plano de execução em 5 etapas](docs/media/editor.png)

A validação roda a cada mudança com as mesmas regras do servidor. Um passo solto, um ciclo ou uma condição sem saída aparecem no próprio canvas antes de executar.

![Validação apontando um passo que não é alcançável a partir de nenhum gatilho](docs/media/validacao.png)

### Entrada e saída de cada passo

Clique em um passo para ver a entrada já interpolada, a saída e a duração de cada execução, gravadas no PostgreSQL.

![Painel de execução mostrando a entrada e a saída do passo Montar resumo](docs/media/inspecionar-passo.png)

### Time-Travel Replay

O pedido chega sem o campo `itens` e o passo "Montar resumo" falha (a execução vai para a DLQ). O passo é corrigido, salvo como v2 e reexecutado a partir dali: as esperas de estoque e frete não rodam de novo, os dados delas são reaproveitados da execução anterior.

![Falha em um passo, correção no inspetor e reexecução a partir dele reaproveitando os passos anteriores](docs/media/time-travel-replay.gif)

### Versionamento

Cada gravação é uma versão imutável. Restaurar uma versão antiga cria uma versão nova, então nada se perde.

![Aba Versões com o histórico v1 e v2 e o botão Restaurar](docs/media/versoes.png)

### Gerar com IA (Prompt-to-Workflow)

Descreva o fluxo em português: o grafo volta validado pelo schema Zod e pelo motor de DAG e abre no canvas para revisão, aqui com um nó `ai.llm` que classifica o lead com saída JSON estruturada.

![Diálogo Gerar com IA criando um fluxo de triagem de leads com webhook, HTTP, nó de LLM e condição](docs/media/gerar-com-ia.gif)

### API documentada

A referência OpenAPI 3.1 em `/docs` é gerada dos mesmos schemas que validam as requisições.

![Swagger UI da FlowForge API em /docs](docs/media/api-docs.png)

## Começando

Requisitos: Node ≥ 22.15, pnpm 10 e Docker.

```bash
pnpm install
cp .env.example .env
pnpm infra:up        # PostgreSQL e Redis
pnpm build
pnpm api             # terminal 1 → http://localhost:3000 (aplica as migrações ao subir)
pnpm worker          # terminal 2 → rode em quantos terminais quiser
pnpm web             # terminal 3 → http://localhost:5173
```

No editor, "Abrir exemplo" carrega um fluxo que roda sem nenhuma API externa.

Pela API:

```bash
curl -X POST localhost:3000/workflows -H 'content-type: application/json' -d @examples/parallel.json
curl -X POST localhost:3000/workflows/exemplo_paralelo/runs
curl localhost:3000/runs/<runId>
```

A referência completa, gerada dos mesmos schemas que validam as requisições, fica em http://localhost:3000/docs (JSON em `/docs/json`).

## Documentação

| Documento | Conteúdo |
| --- | --- |
| [Arquitetura](docs/arquitetura.md) | Como as peças se encaixam, resiliência, replay, motor de grafos e decisões |
| [Operação](docs/operacao.md) | Configuração, logs, métricas, traces, o que fazer em falhas e o que falta para produção |
| [Editor visual](docs/editor.md) | Recursos do canvas e como funciona o tempo real |
| [Camada de IA](docs/ia.md) | Nó `ai.llm`, Prompt-to-Workflow e provedores |
| [Como contribuir](docs/CONTRIBUTING.md) | Ambiente, regras e receitas |

## Estrutura

```
flowforge/
├── apps/
│   ├── web/              # Editor visual (React + Vite + Tailwind + React Flow) com execução ao vivo
│   ├── api/              # API REST (Fastify): workflows, execuções, webhooks, Cron, DLQ
│   ├── worker/           # Worker BullMQ: executa fluxos, retry com backoff, DLQ
│   └── cli/              # CLI: valida e executa workflows JSON localmente
├── docs/                 # Documentação
├── examples/             # Fluxos prontos: linear, paralelo, condicional, ciclo, HTTP
├── packages/
│   ├── shared/           # Schemas Zod + tipos: Workflow, Node, Edge, Result
│   ├── core/             # Motor de DAG: validação, ciclos, camadas paralelas, interpolação, runner, replay
│   ├── ai/               # Provedor Claude (SDK oficial), nó ai.llm e Prompt-to-Workflow
│   ├── observability/    # Logs sem segredos, health checks, métricas e traces
│   ├── queue/            # Filas BullMQ, Cron, backoff, DLQ e as portas (interfaces) de persistência
│   └── db/               # PostgreSQL (Drizzle): workflows versionados, execuções, logs por nó, métricas
├── infra/                # Configuração do Prometheus e painel do Grafana
├── docker-compose.yml    # PostgreSQL 17 + Redis 7 (+ Prometheus, Grafana e Jaeger, opcionais)
└── vitest.config.ts
```

## Comandos

```bash
pnpm test            # unitários + integração (a integração é pulada sem Redis e PostgreSQL)
pnpm test:unit       # só unitários
pnpm test:int        # só integração
pnpm test:coverage   # com cobertura
pnpm typecheck       # tsc estrito em src + testes
pnpm infra:obs       # sobe também Prometheus, Grafana e Jaeger
pnpm infra:down      # derruba tudo (os dados ficam)
pnpm demo            # executa um exemplo no terminal, sem infraestrutura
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
