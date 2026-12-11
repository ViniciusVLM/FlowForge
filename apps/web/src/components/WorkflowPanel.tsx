import { useEditor } from "../store";
import { Field, Input, TextArea } from "./ui";

export const WorkflowPanel = () => {
  const meta = useEditor((s) => s.meta);
  const setMeta = useEditor((s) => s.setMeta);
  const saved = useEditor((s) => s.savedVersion !== null);
  const report = useEditor((s) => s.report);
  const nodes = useEditor((s) => s.nodes);
  const select = useEditor((s) => s.select);
  const labelOf = (id: string) => nodes.find((node) => node.id === id)?.data.label ?? id;

  return (
    <div className="space-y-5 p-4">
      <div>
        <h2 className="text-[14px] font-semibold">Workflow</h2>
        <p className="text-[12.5px] text-ash">Selecione um passo no canvas para editá-lo.</p>
      </div>
      <div className="space-y-3.5">
        <Field label="Nome">
          <Input value={meta.name} onChange={(event) => setMeta({ name: event.target.value })} />
        </Field>
        <Field label="Id" help={saved ? "O id não muda depois de salvo: ele identifica o histórico de versões." : "Letras, números, _ ou -. Aparece nas URLs da API."}>
          <Input mono value={meta.id} disabled={saved} onChange={(event) => setMeta({ id: event.target.value })} />
        </Field>
        <Field label="Descrição">
          <TextArea value={meta.description ?? ""} onChange={(event) => setMeta({ description: event.target.value })} placeholder="O que este fluxo resolve?" />
        </Field>
      </div>

      {nodes.length > 0 && !report.ok && (
        <div>
          <h3 className="mb-1.5 text-[12px] font-medium text-scale">Corrija antes de executar</h3>
          <ul className="space-y-1.5">
            {report.issues.map((issue, index) => (
              <li key={index}>
                <button
                  type="button"
                  disabled={issue.nodeIds.length === 0}
                  onClick={() => issue.nodeIds[0] && select(issue.nodeIds[0])}
                  className="w-full rounded-md border border-scale/30 bg-scale/8 px-3 py-2 text-left text-[12.5px] text-tin enabled:hover:border-scale/60"
                >
                  {issue.nodeIds.length > 0 && <span className="mb-0.5 block text-[11.5px] text-scale">{issue.nodeIds.map(labelOf).join(", ")}</span>}
                  {issue.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {report.plan && (
        <div>
          <h3 className="mb-1 text-[12px] font-medium text-ash">Plano de execução</h3>
          <p className="mb-2 text-[12px] text-slag">Passos na mesma etapa rodam em paralelo.</p>
          <ol className="space-y-1.5">
            {report.plan.layers.map((layer, index) => (
              <li key={index} className="flex gap-2.5">
                <span className="mt-0.5 w-4 shrink-0 text-right text-[11.5px] text-slag tabular-nums">{index + 1}</span>
                <div className="flex flex-wrap gap-1">
                  {layer.map((id) => (
                    <button key={id} type="button" onClick={() => select(id)} className="rounded bg-iron-2 px-1.5 py-0.5 text-[12px] text-tin hover:bg-seam">
                      {labelOf(id)}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
};
