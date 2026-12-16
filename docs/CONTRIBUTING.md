# Como contribuir

## Ambiente

Node ≥ 22.15, pnpm 10 e Docker.

```bash
pnpm install
pnpm infra:up
pnpm typecheck && pnpm test
```

Os testes de integração (`*.int.test.ts`) usam Redis e PostgreSQL reais, com um banco descartável e um prefixo próprio por suíte. Sem os serviços no ar, eles são **pulados**, não falham: confira o número de `skipped` antes de confiar no resultado.

## Regras do código

- TypeScript estrito, sem `any`. Dados que cruzam uma fronteira (HTTP, fila, banco, IA) são validados com Zod.
- O motor de grafos (`packages/core`) exige teste unitário para toda mudança e não ganha dependências de infraestrutura.
- Erros previsíveis têm `code` estável. Quem consome decide pelo código, nunca pela mensagem.
- Cobertura mínima: 90% de linhas e funções, 85% de ramos (`pnpm test:coverage`).
- Comentários explicam o porquê, não o quê. Textos para o usuário em português.

## Receitas

**Novo tipo de nó**
1. Schema do `config` em `packages/shared/src/schemas/node.ts`.
2. Executor em `packages/core/src/executors.ts`, com testes. Marque falhas transitórias como `retryable`.
3. Item na paleta, em `apps/web/src/lib/catalog.ts`.
4. Descrição no prompt de geração, em `packages/ai/src/prompt-to-workflow.ts`.

**Nova rota na API**
1. Schemas de entrada e saída em `apps/api/src/contract.ts`.
2. Rota em `apps/api/src/app.ts`.
3. Operação em `apps/api/src/openapi.ts`. O teste de contrato falha se a rota não estiver documentada ou se a resposta real tiver campos fora do schema.

**Mudança no banco**
1. Edite `packages/db/src/schema.ts` e rode `pnpm db:generate`.
2. Revise o SQL gerado. Migrações já publicadas não são editadas.

**Nova métrica:** em `packages/observability/src/metrics.ts`. Rótulos só com valores de um conjunto pequeno e fechado, nunca ids.

## Testes de falha simulada

`apps/worker/test/e2e.int.test.ts` sobe a API, dois workers e uma API externa HTTP instável contra Redis e PostgreSQL reais e prova que:

- uma API que cai 2× (503) se recupera com backoff, e o nó anterior **não** é chamado de novo;
- uma API fora do ar esgota as tentativas, cai na DLQ e, depois de voltar, o reprocessamento termina sem refazer o início;
- um 404 vai direto para a DLQ, com uma única tentativa;
- 40 webhooks simultâneos são divididos entre os dois workers sem perder nenhum;
- o Cron dispara execuções e some junto com o workflow;
- um nó com URL errada falha (404); depois da correção, numa nova versão, o replay a partir dele termina sem chamar de novo os passos anteriores. Os logs por tentativa e as métricas refletem as duas execuções;
- um cliente WebSocket acompanha cada passo enquanto o worker executa, com os status `queued → running → succeeded` na ordem.

## Commits

Mensagens no formato `tipo(escopo): descrição`, por exemplo `feat(worker): pausa por workflow`.
