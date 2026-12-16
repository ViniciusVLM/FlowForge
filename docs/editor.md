# Editor visual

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
