import { RotateCcw } from "lucide-react";
import { useEditor } from "../store";
import { Button } from "./ui";

export const VersionsPanel = () => {
  const versions = useEditor((s) => s.versions);
  const current = useEditor((s) => s.savedVersion);
  const dirty = useEditor((s) => s.dirty);
  const rollback = useEditor((s) => s.rollback);

  if (current === null) return <p className="p-4 text-[12.5px] text-slag">O histórico começa quando você salva o workflow pela primeira vez.</p>;

  return (
    <div className="p-4">
      <p className="mb-3 text-[12.5px] text-ash">Cada vez que você salva, uma versão nova é criada. Restaurar uma versão antiga também cria uma versão nova, então nada se perde.</p>
      <ol className="space-y-1.5">
        {versions.map((version) => (
          <li key={version.version} className="flex items-start gap-3 rounded-md border border-seam px-3 py-2">
            <span className="mt-0.5 w-8 shrink-0 text-[12.5px] font-semibold text-tin">v{version.version}</span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] text-tin">{version.message ?? version.name}</div>
              <div className="text-[11.5px] text-slag">{new Date(version.createdAt).toLocaleString("pt-BR")}</div>
            </div>
            {version.version === current ? (
              <span className="mt-0.5 text-[11.5px] text-quench">Atual</span>
            ) : (
              <Button
                variant="ghost"
                className="h-7 px-2"
                icon={<RotateCcw size={13} />}
                onClick={() => {
                  if (dirty && !window.confirm("As alterações não salvas serão descartadas. Restaurar mesmo assim?")) return;
                  void rollback(version.version);
                }}
              >
                Restaurar
              </Button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
};
