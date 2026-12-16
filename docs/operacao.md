# Operação

Como configurar, observar e cuidar de uma instalação do FlowForge.

## Configuração

Tudo vem de variáveis de ambiente, validadas na subida (erro de configuração impede o processo de iniciar). Localmente, `pnpm api` e `pnpm worker` leem o `.env`.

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
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (vazia) | Coletor OTLP/HTTP dos traces. Vazia = tracing desligado |
| `TRACING_SAMPLE_RATIO` | `1` | Fração dos traces gravados (0 a 1) |
| `API_DOCS` | `true` | Serve a documentação da API em `/docs` |

As variáveis da IA estão em [ia.md](ia.md).

## Painéis locais

```bash
pnpm infra:obs
```

| Serviço | Endereço | Para quê |
| --- | --- | --- |
| Grafana | http://localhost:3001 | Painel pronto com filas, falhas, latência e tokens |
| Jaeger | http://localhost:16686 | Linha do tempo de cada execução |
| Prometheus | http://localhost:9090 | Consultas livres às métricas |

O Grafana abre direto no painel, sem login, em modo leitura. Para editar, entre como `admin` com a senha de `GRAFANA_PASSWORD` (padrão `flowforge`). No Linux, inicie a API com `API_HOST=0.0.0.0` e o worker com `WORKER_HTTP_HOST=0.0.0.0` para o Prometheus alcançá-los de dentro do Docker.

## Logs

API e worker escrevem JSON (pino) na saída padrão. Cada requisição recebe um `requestId` (ou aproveita o `x-request-id` do cliente), que volta na resposta, viaja no job e aparece em cada linha do worker, junto de `runId`, `jobId`, `workflowId` e `attempt`. Para seguir um pedido do HTTP até o nó que falhou, filtre por um único valor:

```bash
pnpm worker | grep pedido-42
```

- Com `LOG_LEVEL=debug`, cada nó concluído também vira uma linha. Entradas e saídas nunca vão para o log: ficam em `GET /runs/:id/executions`.
- Execuções do Cron não têm `requestId`; use o `runId`.
- Segredos são ocultados: campos como `authorization`, `apiKey` e `password`, credenciais em URLs, tokens `Bearer`, chaves `sk-…` e os valores da query string das requisições. É uma rede de segurança por nome e formato: um segredo em texto livre, sem formato reconhecível, não é detectado.
- Com o tracing ligado, as linhas escritas durante uma requisição ou tentativa trazem também `traceId`.

## Traces

Defina `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` no `.env` e reinicie a API e o worker. Cada requisição vira um trace:

```
POST /webhooks/*              flowforge-api
├── run.attempt  (retrying)   flowforge-worker
│   ├── node trigger.webhook
│   ├── node action.http
│   └── node action.http      erro: HTTP 503
└── run.attempt  (succeeded)  flowforge-worker
    ├── node action.http
    └── node transform.json
```

- No Jaeger, escolha o serviço `flowforge-api` e preencha "Attributes" com `flowforge.run_id=<id>` ou `flowforge.request_id=<id>`.
- O contexto viaja no job, no formato W3C. Se quem chama a API enviar `traceparent`, o trace dele continua no FlowForge.
- Execuções do Cron começam um trace próprio.
- Entradas e saídas dos nós não vão para os spans. Mensagens de erro passam pela mesma ocultação de segredos dos logs.
- Se o coletor cair, as execuções não são afetadas: os spans se perdem e o log avisa.

## Health checks

| Rota | API | Worker | Significado |
| --- | --- | --- | --- |
| `/health/live` | sim | sim | O processo responde. Use para decidir reiniciar. |
| `/health/ready` | sim | sim | Redis, PostgreSQL (e, no worker, o consumo da fila) estão ok. Responde `503` se algo falhar. Use para decidir enviar carga. |
| `/health` | sim | não | Versão resumida de `/health/ready`. |

O worker atende em `http://127.0.0.1:9464`. Se a porta estiver ocupada (vários workers na mesma máquina), ele usa a próxima livre e registra qual foi no log.

## Métricas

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

## O que fazer quando…

**A DLQ está crescendo.** `GET /dlq` mostra o motivo de cada entrada.
- `RETRIES_EXHAUSTED`: o serviço externo ficou fora do ar por mais tempo que o backoff cobre. Quando ele voltar, `POST /dlq/:runId/retry` continua do nó que falhou.
- `NON_RETRYABLE`: erro de configuração ou 4xx. Corrija o workflow, salve e use `POST /runs/:id/replay`; o retry da DLQ repetiria a versão antiga.
- `WORKER_ERROR`: falha de infraestrutura. Procure o `runId` nos logs do worker.

**A fila cresce e não esvazia.** Veja se há workers no ar (`/health/ready` de cada um). Se houver, suba mais processos ou aumente `WORKER_CONCURRENCY`; confira também se um nó lento não ocupa todas as vagas ("Duração dos nós por tipo" no painel).

**`/health/ready` responde 503.** O corpo diz qual dependência falhou; a causa está no log, na linha "dependência indisponível".

**Uma execução específica falhou.** `GET /runs/:id/executions` traz a entrada e a saída de cada tentativa de cada nó.

## Banco de dados

```bash
pnpm db:migrate    # aplica as migrações (a API também aplica ao subir)
pnpm db:generate   # gera uma nova migração após alterar packages/db/src/schema.ts
```

Faça backup do PostgreSQL: ele guarda workflows, versões e execuções. O Redis guarda a fila, a DLQ e os agendamentos; use-o com persistência (AOF) e `noeviction`, como no `docker-compose.yml`.

## Antes de expor na internet

O FlowForge ainda **não** traz estes itens. Resolva-os na infraestrutura:

- **Autenticação:** nenhuma rota da API exige login. Coloque um proxy autenticado na frente e exponha sem login só `/webhooks/*`.
- **Rotas internas:** bloqueie `/metrics`, `/health` e `/docs` no proxy (ou use `API_DOCS=false`).
- **Assinatura de webhooks:** qualquer um que saiba o caminho pode disparar o fluxo.
- **Segredos nos fluxos:** valores escritos no `config` de um nó ficam em texto puro no banco, nas versões e nos logs de execução por nó.
- **Acesso à rede:** o nó `action.http` chama qualquer endereço que o worker alcance, inclusive internos. Restrinja a saída de rede dos workers.
- **Retenção:** `runs` e `node_executions` crescem sem limite. Agende uma limpeza.
