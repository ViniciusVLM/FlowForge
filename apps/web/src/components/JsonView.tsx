import { useState } from "react";
import { Check, Copy } from "lucide-react";

export const JsonView = ({ value, label }: { value: unknown; label: string }) => {
  const [copied, setCopied] = useState(false);
  const text = value === undefined ? "" : JSON.stringify(value, null, 2);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[12px] font-medium text-ash">{label}</span>
        {text && (
          <button
            type="button"
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slag hover:bg-iron-2 hover:text-tin"
            onClick={() => {
              void navigator.clipboard?.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? "Copiado" : "Copiar"}
          </button>
        )}
      </div>
      {text ? (
        <pre className="scroll-thin max-h-64 overflow-auto rounded-md border border-seam bg-anvil p-2.5 font-mono text-[11.5px] leading-relaxed text-tin/90">{text}</pre>
      ) : (
        <p className="rounded-md border border-dashed border-seam px-2.5 py-2 text-[12px] text-slag">Nada registrado.</p>
      )}
    </div>
  );
};
