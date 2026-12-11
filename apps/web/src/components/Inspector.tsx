import type { InspectorTab } from "../store";
import { useEditor } from "../store";
import { isActive } from "../lib/live";
import { NodePanel } from "./NodePanel";
import { RunPanel } from "./RunPanel";
import { VersionsPanel } from "./VersionsPanel";
import { WorkflowPanel } from "./WorkflowPanel";
import { cx } from "./ui";

const TABS: readonly { id: InspectorTab; label: string }[] = [
  { id: "node", label: "Configurar" },
  { id: "run", label: "Execução" },
  { id: "versions", label: "Versões" },
];

export const Inspector = () => {
  const tab = useEditor((s) => s.inspectorTab);
  const setTab = useEditor((s) => s.setTab);
  const selected = useEditor((s) => (s.selectedNodeId ? s.nodes.find((node) => node.id === s.selectedNodeId) : undefined));
  const running = useEditor((s) => (s.run ? isActive(s.run.meta) : false));

  return (
    <aside className="flex w-[372px] shrink-0 flex-col border-l border-seam bg-iron/60">
      <div role="tablist" className="flex h-11 shrink-0 items-end gap-1 border-b border-seam px-3">
        {TABS.map((item) => (
          <button
            key={item.id}
            role="tab"
            type="button"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={cx(
              "-mb-px flex items-center gap-1.5 border-b-2 px-2.5 pb-2.5 text-[13px] transition-colors",
              tab === item.id ? "border-ember text-tin" : "border-transparent text-ash hover:text-tin",
            )}
          >
            {item.label}
            {item.id === "run" && running && <span className="size-1.5 animate-pulse rounded-full bg-ember" />}
          </button>
        ))}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {tab === "node" && (selected ? <NodePanel key={selected.id} node={selected} /> : <WorkflowPanel />)}
        {tab === "run" && <RunPanel />}
        {tab === "versions" && <VersionsPanel />}
      </div>
    </aside>
  );
};
