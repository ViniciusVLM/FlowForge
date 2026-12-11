import { History, RotateCcw } from "lucide-react";
import type { RunMeta } from "@flowforge/shared";
import { specOf } from "../lib/catalog";
import { formatDuration, isActive, NODE_STATUS_LABEL, RUN_STATUS_LABEL, type RunView } from "../lib/live";
import { useEditor } from "../store";
import { JsonView } from "./JsonView";
import { Button, cx, Field, Select, TextArea } from "./ui";

const STATUS_TONE: Record<RunMeta["status"], string> = {
  queued: "text-ash",
  running: "text-ember",
  retrying: "text-brass",
  succeeded: "text-quench",
  failed: "text-scale",
};

const time = (iso: string | undefined) => (iso ? new Date(iso).toLocaleTimeString("pt-BR") : "");

const runDuration = (meta: RunMeta): number | undefined =>
  meta.startedAt && meta.finishedAt ? Date.parse(meta.finishedAt) - Date.parse(meta.startedAt) : undefined;

const StartForm = () => {
  const nodes = useEditor((s) => s.nodes);
  const payloadText = useEditor((s) => s.payloadText);
  const setPayload = useEditor((s) => s.setPayload);
  const triggerId = useEditor((s) => s.triggerId);
  const setTrigger = useEditor((s) => s.setTrigger);
  const followLive = useEditor((s) => s.followLive);
  const setFollowLive = useEditor((s) => s.setFollowLive);
  const triggers = nodes.filter((node) => specOf(node.data.kind).category === "trigger");
  let payloadError: string | null = null;
  try {
    JSON.parse(payloadText.trim() || "{}");
  } catch {
    payloadError = "JSON inválido";
  }

  return (
    <div className="space-y-3">
      {triggers.length > 1 && (
        <Field label="Começar por">
          <Select value={triggerId ?? ""} onChange={(event) => setTrigger(event.target.value || null)}>
            <option value="">Escolha um gatilho</option>
            {triggers.map((node) => (
              <option key={node.id} value={node.id}>
                {node.data.label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="Dados de entrada (JSON)" error={payloadError} help="Disponíveis para os próximos passos como {{id_do_gatilho.campo}}.">
        <TextArea mono rows={5} invalid={payloadError !== null} value={payloadText} onChange={(event) => setPayload(event.target.value)} />
      </Field>
      <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ash">
        <input type="checkbox" className="accent-[#ff8a3d]" checked={followLive} onChange={(event) => setFollowLive(event.target.checked)} />
        Acompanhar execuções disparadas por webhook e agendamento
      </label>
    </div>
  );
};

const NodeDetail = ({ run, nodeId }: { run: RunView; nodeId: string }) => {
  const node = useEditor((s) => s.nodes.find((n) => n.id === nodeId));
  const busy = useEditor((s) => s.busy);
  const replayFrom = useEditor((s) => s.replayFrom);
  const live = run.nodes[nodeId];
  const active = isActive(run.meta);

  return (
    <div className="space-y-3 rounded-lg border border-seam bg-iron-2/40 p-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="truncate text-[13px] font-semibold">{node?.data.label ?? nodeId}</h3>
        <span className="shrink-0 text-[12px] text-ash">
          {live ? (live.restored ? "Reaproveitado" : NODE_STATUS_LABEL[live.status]) : "Não executado"}
          {live?.durationMs !== undefined && !live.restored ? `, ${formatDuration(live.durationMs)}` : ""}
          {live?.attempt !== undefined && live.attempt > 1 ? `, tentativa ${live.attempt}` : ""}
        </span>
      </div>
      {live?.error && (
        <div className="rounded-md border border-scale/40 bg-scale/8 px-2.5 py-2 text-[12.5px] text-scale">
          {live.error.message}
          {live.error.code && <span className="ml-1 font-mono text-[11px] opacity-80">({live.error.code})</span>}
        </div>
      )}
      <JsonView label="Entrada" value={live?.input} />
      <JsonView label="Saída" value={live?.output} />
      <Button
        icon={<RotateCcw size={14} />}
        className="w-full justify-center"
        disabled={active || busy !== null}
        onClick={() => void replayFrom(nodeId)}
        title={active ? "Aguarde a execução terminar" : "Cria uma nova execução que reaproveita os passos anteriores e refaz este e os seguintes"}
      >
        Reexecutar a partir daqui
      </Button>
      <p className="text-[11.5px] text-slag">Usa a versão salva mais recente do workflow. Corrija o passo, salve e reexecute sem repetir o que já deu certo.</p>
    </div>
  );
};

const RunSummary = ({ run }: { run: RunView }) => {
  const savedVersion = useEditor((s) => s.savedVersion);
  const openRun = useEditor((s) => s.openRun);
  const { meta } = run;
  const replayLabel = useEditor((s) => s.nodes.find((node) => node.id === meta.replayFromNodeId)?.data.label ?? meta.replayFromNodeId);
  const counts = Object.values(run.nodes).reduce<Record<string, number>>((acc, node) => {
    const key = node.restored ? "restored" : node.status;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  return (
    <div className="rounded-lg border border-seam p-3">
      <div className="flex items-center justify-between">
        <span className={cx("text-[13.5px] font-semibold", STATUS_TONE[meta.status])}>{RUN_STATUS_LABEL[meta.status]}</span>
        <span className="text-[12px] text-slag tabular-nums">{formatDuration(runDuration(meta))}</span>
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
        <dt className="text-slag">Início</dt>
        <dd className="text-ash">{time(meta.startedAt ?? meta.createdAt)}</dd>
        <dt className="text-slag">Tentativas</dt>
        <dd className="text-ash">
          {meta.attempts} de {meta.maxAttempts}
        </dd>
        <dt className="text-slag">Versão</dt>
        <dd className="text-ash">
          v{meta.workflowVersion}
          {savedVersion !== null && meta.workflowVersion !== savedVersion ? " (o canvas mostra outra versão)" : ""}
        </dd>
        <dt className="text-slag">Passos</dt>
        <dd className="text-ash">
          {counts["succeeded"] ?? 0} concluídos
          {counts["restored"] ? `, ${counts["restored"]} reaproveitados` : ""}
          {counts["failed"] ? `, ${counts["failed"]} com falha` : ""}
        </dd>
      </dl>
      {meta.replayOf && (
        <button type="button" onClick={() => void openRun(meta.replayOf as string)} className="mt-2 text-[12px] text-ash underline decoration-seam-2 underline-offset-2 hover:text-tin">
          Replay de uma execução anterior, a partir de “{replayLabel}”
        </button>
      )}
      {meta.error && meta.status !== "succeeded" && <p className="mt-2 text-[12.5px] text-scale">{meta.error.message}</p>}
      {meta.deadLettered && <p className="mt-1 text-[12px] text-slag">Enviada para a fila de falhas (DLQ).</p>}
    </div>
  );
};

const RecentRuns = () => {
  const runs = useEditor((s) => s.runs);
  const current = useEditor((s) => s.run?.meta.id);
  const openRun = useEditor((s) => s.openRun);
  if (runs.length === 0) return null;
  return (
    <div>
      <h3 className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-ash">
        <History size={13} /> Execuções recentes
      </h3>
      <ul className="space-y-0.5">
        {runs.map((meta) => (
          <li key={meta.id}>
            <button
              type="button"
              onClick={() => void openRun(meta.id)}
              className={cx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-iron-2", meta.id === current && "bg-iron-2")}
            >
              <span className={cx("w-28 shrink-0", STATUS_TONE[meta.status])}>{RUN_STATUS_LABEL[meta.status]}</span>
              <span className="text-slag">{meta.replayOf ? "replay" : meta.triggerKind === "manual" ? "manual" : meta.triggerKind}</span>
              <span className="ml-auto text-slag tabular-nums">{time(meta.createdAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

export const RunPanel = () => {
  const run = useEditor((s) => s.run);
  const selectedNodeId = useEditor((s) => s.selectedNodeId);
  const saved = useEditor((s) => s.savedVersion !== null);
  return (
    <div className="space-y-5 p-4">
      <StartForm />
      {run ? (
        <>
          <RunSummary run={run} />
          {selectedNodeId ? (
            <NodeDetail run={run} nodeId={selectedNodeId} />
          ) : (
            <p className="text-[12.5px] text-slag">Clique em um passo no canvas para ver a entrada, a saída e reexecutar a partir dele.</p>
          )}
        </>
      ) : (
        <p className="text-[12.5px] text-slag">{saved ? "Clique em Executar para ver cada passo acontecer no canvas." : "Salve o workflow para executá-lo."}</p>
      )}
      <RecentRuns />
    </div>
  );
};
