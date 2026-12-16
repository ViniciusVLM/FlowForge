import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, CircleAlert, LayoutGrid, LoaderCircle, Play, Plus, Save, Sparkles } from "lucide-react";
import { useEditor } from "../store";
import { BrandMark } from "./icons";
import { Button, cx, Kbd } from "./ui";

const WorkflowSwitcher = () => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const meta = useEditor((s) => s.meta);
  const workflows = useEditor((s) => s.workflows);
  const openWorkflow = useEditor((s) => s.open);
  const newDraft = useEditor((s) => s.newDraft);
  const dirty = useEditor((s) => s.dirty);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const confirmLeave = () => !dirty || window.confirm("Há alterações não salvas neste workflow. Descartar e continuar?");

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex h-8 max-w-[320px] items-center gap-1.5 rounded-md px-2 text-[14px] font-semibold text-tin hover:bg-iron-2"
      >
        <span className="truncate">{meta.name || "Sem nome"}</span>
        <ChevronDown size={15} className="shrink-0 text-ash" />
      </button>
      {open && (
        <div className="absolute top-10 left-0 z-50 w-80 overflow-hidden rounded-lg border border-seam bg-iron shadow-2xl shadow-black/40">
          <ul className="scroll-thin max-h-80 overflow-y-auto py-1">
            {workflows.length === 0 && <li className="px-3 py-2 text-[13px] text-slag">Nenhum workflow salvo ainda.</li>}
            {workflows.map((workflow) => (
              <li key={workflow.id}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-iron-2"
                  onClick={() => {
                    if (!confirmLeave()) return;
                    setOpen(false);
                    void openWorkflow(workflow.id);
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-tin">{workflow.name}</span>
                    <span className="block truncate font-mono text-[11px] text-slag">{workflow.id}</span>
                  </span>
                  <span className="text-[11px] text-slag">v{workflow.version}</span>
                  {workflow.id === meta.id && <Check size={14} className="text-quench" />}
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="flex w-full items-center gap-2 border-t border-seam px-3 py-2.5 text-[13px] text-tin hover:bg-iron-2"
            onClick={() => {
              if (!confirmLeave()) return;
              setOpen(false);
              newDraft();
            }}
          >
            <Plus size={14} /> Novo workflow
          </button>
        </div>
      )}
    </div>
  );
};

const ValidationStatus = () => {
  const report = useEditor((s) => s.report);
  const empty = useEditor((s) => s.nodes.length === 0);
  const setTab = useEditor((s) => s.setTab);
  const select = useEditor((s) => s.select);
  if (empty) return null;
  if (report.ok) {
    const layers = report.plan?.layers.length ?? 0;
    return (
      <span className="hidden items-center gap-1.5 text-[12.5px] text-ash lg:flex">
        <span className="size-1.5 rounded-full bg-quench" />
        Grafo válido, {layers} {layers === 1 ? "etapa" : "etapas"} em sequência
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => {
        select(null);
        setTab("node");
      }}
      className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] text-scale hover:bg-scale/10"
    >
      <CircleAlert size={14} />
      {report.issues.length === 1 ? "1 problema no grafo" : `${report.issues.length} problemas no grafo`}
    </button>
  );
};

const LiveStatus = () => {
  const status = useEditor((s) => s.socket);
  const label = status === "online" ? "Tempo real conectado" : status === "connecting" ? "Conectando ao tempo real" : "Tempo real desconectado, tentando de novo";
  return (
    <span className="flex items-center gap-1.5 text-[12px] text-slag" title={label}>
      <span className={cx("size-2 rounded-full", status === "online" ? "bg-quench" : status === "connecting" ? "animate-pulse bg-brass" : "bg-scale")} />
      <span className="hidden xl:inline">{status === "online" ? "Ao vivo" : status === "connecting" ? "Conectando" : "Offline"}</span>
    </span>
  );
};

export const TopBar = () => {
  const savedVersion = useEditor((s) => s.savedVersion);
  const dirty = useEditor((s) => s.dirty);
  const busy = useEditor((s) => s.busy);
  const empty = useEditor((s) => s.nodes.length === 0);
  const valid = useEditor((s) => s.report.ok);
  const save = useEditor((s) => s.save);
  const execute = useEditor((s) => s.execute);
  const arrange = useEditor((s) => s.arrange);
  const aiEnabled = useEditor((s) => s.aiEnabled);
  const openAi = useEditor((s) => s.setAiDialog);

  return (
    <header className="flex h-13 shrink-0 items-center gap-3 border-b border-seam bg-iron px-3">
      <div className="flex items-center gap-2 pr-1">
        <BrandMark />
        <span className="text-[14px] font-bold tracking-tight">FlowForge</span>
      </div>
      <span className="h-5 w-px bg-seam" />
      <WorkflowSwitcher />
      <span className="rounded border border-seam px-1.5 py-0.5 text-[11px] text-ash">{savedVersion === null ? "Rascunho" : `v${savedVersion}`}</span>
      {dirty && <span className="text-[12px] text-brass">Alterações não salvas</span>}

      <div className="ml-auto flex items-center gap-3">
        <ValidationStatus />
        <LiveStatus />
        <span className="h-5 w-px bg-seam" />
        <Button
          variant="ghost"
          icon={busy === "generating" ? <LoaderCircle size={15} className="animate-spin" /> : <Sparkles size={15} />}
          onClick={() => openAi(true)}
          disabled={aiEnabled !== true || (busy !== null && busy !== "generating")}
          title={aiEnabled ? "Descrever o fluxo em português e gerar o grafo validado" : "IA desligada: defina ANTHROPIC_API_KEY no .env da API"}
        >
          Gerar com IA
        </Button>
        <Button variant="ghost" icon={<LayoutGrid size={15} />} onClick={arrange} disabled={empty} title="Organizar em colunas pelas etapas do motor">
          Organizar
        </Button>
        <Button
          icon={busy === "saving" ? <LoaderCircle size={15} className="animate-spin" /> : <Save size={15} />}
          onClick={() => void save()}
          disabled={empty || busy !== null || (!dirty && savedVersion !== null)}
          title="Salvar uma nova versão (Ctrl+S)"
        >
          Salvar <Kbd>Ctrl S</Kbd>
        </Button>
        <Button
          variant="primary"
          icon={busy === "running" ? <LoaderCircle size={15} className="animate-spin" /> : <Play size={15} fill="currentColor" />}
          onClick={() => void execute()}
          disabled={empty || !valid || busy !== null}
          title={dirty || savedVersion === null ? "Salva e executa (Ctrl+Enter)" : "Executar (Ctrl+Enter)"}
        >
          {dirty || savedVersion === null ? "Salvar e executar" : "Executar"}
        </Button>
      </div>
    </header>
  );
};
