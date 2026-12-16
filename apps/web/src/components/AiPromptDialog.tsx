import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Sparkles, X } from "lucide-react";
import { useEditor } from "../store";
import { Button, Kbd, TextArea } from "./ui";

const EXAMPLES = [
  "Quando chegar um pedido pelo webhook /pedidos, consulte o estoque na API https://api.exemplo.com/estoque e, se o total passar de R$ 1.000, peça aprovação; senão, confirme o pedido.",
  "Todo dia útil às 9h, busque as notícias em https://api.exemplo.com/noticias, resuma com IA em 5 tópicos e monte a mensagem para o Slack.",
  "Ao receber um chamado de suporte, classifique a urgência com IA e, se for urgente, avise o plantão por HTTP.",
];

const MAX_LENGTH = 4000;

/**
 * Prompt-to-Workflow: descreva o fluxo em português e receba um rascunho já
 * validado pelo servidor (schema Zod + motor de DAG), aberto no canvas para revisão.
 */
export const AiPromptDialog = () => {
  const open = useEditor((s) => s.aiDialogOpen);
  const setOpen = useEditor((s) => s.setAiDialog);
  const generate = useEditor((s) => s.generateFromPrompt);
  const busy = useEditor((s) => s.busy);
  const dirty = useEditor((s) => s.dirty);
  const [prompt, setPrompt] = useState("");
  const abort = useRef<AbortController | null>(null);
  const generating = busy === "generating";

  const close = () => {
    abort.current?.abort();
    abort.current = null;
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  if (!open) return null;

  const submit = async () => {
    const text = prompt.trim();
    if (text.length < 3 || generating) return;
    if (dirty && !window.confirm("Há alterações não salvas neste workflow. Substituir pelo rascunho gerado?")) return;
    abort.current = new AbortController();
    const ok = await generate(text, abort.current.signal);
    abort.current = null;
    if (ok) setPrompt("");
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-anvil/70 p-4 backdrop-blur-sm" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div role="dialog" aria-modal="true" aria-labelledby="ai-dialog-title" className="w-full max-w-xl rounded-xl border border-seam bg-iron shadow-2xl shadow-black/50">
        <div className="flex items-start gap-3 border-b border-seam px-5 py-4">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ember/15 text-ember">
            <Sparkles size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="ai-dialog-title" className="text-[15px] font-semibold">
              Gerar workflow com IA
            </h2>
            <p className="mt-0.5 text-[12.5px] text-ash">Descreva o fluxo. O rascunho volta validado pelas mesmas regras do servidor e abre no canvas para você revisar antes de salvar.</p>
          </div>
          <button type="button" onClick={close} className="rounded-md p-1 text-slag hover:bg-iron-2 hover:text-tin" aria-label="Fechar">
            <X size={16} />
          </button>
        </div>

        <div className="space-y-3 px-5 py-4">
          <TextArea
            autoFocus
            value={prompt}
            maxLength={MAX_LENGTH}
            disabled={generating}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                void submit();
              }
            }}
            placeholder="Ex.: quando chegar um pedido pelo webhook, consulte o estoque e avise o time se faltar produto..."
            className="min-h-32 font-sans text-[13.5px]"
          />
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLES.map((example) => (
              <button
                key={example}
                type="button"
                disabled={generating}
                onClick={() => setPrompt(example)}
                className="max-w-full truncate rounded-full border border-seam px-2.5 py-1 text-left text-[11.5px] text-ash hover:border-seam-2 hover:text-tin disabled:opacity-45"
                title={example}
              >
                {example.length > 64 ? `${example.slice(0, 64)}…` : example}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3 border-t border-seam px-5 py-3">
          <span className="text-[11.5px] text-slag">{prompt.length}/{MAX_LENGTH}</span>
          {generating && <span className="text-[12px] text-ash">Gerando e validando o grafo, pode levar alguns segundos…</span>}
          <div className="ml-auto flex gap-2">
            <Button variant="ghost" onClick={close}>
              {generating ? "Cancelar" : "Fechar"}
            </Button>
            <Button
              variant="primary"
              icon={generating ? <LoaderCircle size={15} className="animate-spin" /> : <Sparkles size={15} />}
              disabled={prompt.trim().length < 3 || generating}
              onClick={() => void submit()}
            >
              Gerar <Kbd>Ctrl Enter</Kbd>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
