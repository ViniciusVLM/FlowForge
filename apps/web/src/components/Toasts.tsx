import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useEditor } from "../store";
import { cx } from "./ui";

export const Toasts = () => {
  const toasts = useEditor((s) => s.toasts);
  const dismiss = useEditor((s) => s.dismiss);
  return (
    <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 flex w-[440px] -translate-x-1/2 flex-col gap-2" role="status" aria-live="polite">
      {toasts.map((toast) => {
        const Icon = toast.tone === "error" ? CircleAlert : toast.tone === "success" ? CircleCheck : Info;
        return (
          <div
            key={toast.id}
            className={cx(
              "pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-iron px-3 py-2.5 text-[13px] shadow-2xl shadow-black/50",
              toast.tone === "error" ? "border-scale/50" : toast.tone === "success" ? "border-quench/40" : "border-seam",
            )}
          >
            <Icon size={16} className={cx("mt-0.5 shrink-0", toast.tone === "error" ? "text-scale" : toast.tone === "success" ? "text-quench" : "text-ash")} />
            <span className="flex-1">{toast.text}</span>
            <button type="button" aria-label="Fechar aviso" className="text-slag hover:text-tin" onClick={() => dismiss(toast.id)}>
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
