import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { CircleAlert, CornerDownRight, LoaderCircle } from "lucide-react";
import { OUTPUT_LABELS, specOf } from "../lib/catalog";
import type { ForgeNode as ForgeNodeType } from "../lib/convert";
import { formatDuration, NODE_STATUS_LABEL } from "../lib/live";
import { useEditor } from "../store";
import { CATEGORY_TINT, NODE_ICONS } from "./icons";
import { cx } from "./ui";

const STATUS_FRAME: Record<string, string> = {
  running: "node-heat",
  succeeded: "border-quench/60",
  failed: "border-scale shadow-[0_0_0_1px_var(--color-scale)]",
  skipped: "opacity-40 border-dashed",
  cancelled: "opacity-60 border-dashed",
  pending: "",
};

export const ForgeNode = memo(({ id, data, selected }: NodeProps<ForgeNodeType>) => {
  const spec = specOf(data.kind);
  const Icon = NODE_ICONS[data.kind];
  const tint = CATEGORY_TINT[spec.category];
  const live = useEditor((state) => state.run?.nodes[id]);
  const issues = useEditor((state) => state.report.byNode.get(id));
  const trigger = spec.category === "trigger";
  const status = live?.status;

  return (
    <div
      className={cx(
        "relative w-[236px] rounded-[10px] border bg-iron text-left transition-[border-color,opacity] duration-200",
        selected ? "border-tin/70" : "border-seam",
        status ? STATUS_FRAME[status] : "",
      )}
      title={issues?.map((issue) => issue.message).join("\n")}
    >
      {!trigger && <Handle type="target" position={Position.Left} />}

      <div className="flex items-start gap-2.5 px-3 pt-3 pb-2.5">
        <span className={cx("mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg", tint.chip)}>
          <Icon size={16} strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] leading-tight font-semibold text-tin">{data.label}</div>
          <div className="mt-0.5 truncate text-[12px] text-ash">{spec.title}</div>
        </div>
        {issues && issues.length > 0 && (
          <span className="mt-0.5 text-scale" aria-label={`${issues.length} problema(s)`}>
            <CircleAlert size={15} />
          </span>
        )}
      </div>

      {live && (
        <div className="flex items-center gap-1.5 border-t border-seam/80 px-3 py-1.5 text-[11.5px]">
          {status === "running" ? (
            <LoaderCircle size={12} className="animate-spin text-ember" />
          ) : (
            <span
              className={cx(
                "size-1.5 rounded-full",
                status === "succeeded" && "bg-quench",
                status === "failed" && "bg-scale",
                (status === "skipped" || status === "cancelled" || status === "pending") && "bg-slag",
              )}
            />
          )}
          <span className={cx(status === "running" ? "text-ember" : status === "failed" ? "text-scale" : "text-ash")}>
            {live.restored ? "Reaproveitado" : NODE_STATUS_LABEL[live.status]}
          </span>
          {live.durationMs !== undefined && !live.restored && <span className="ml-auto text-slag tabular-nums">{formatDuration(live.durationMs)}</span>}
          {live.restored && <CornerDownRight size={12} className="ml-auto text-slag" />}
        </div>
      )}
      {status === "failed" && live?.error && <div className="line-clamp-2 px-3 pb-2 text-[11.5px] text-scale/90">{live.error.message}</div>}

      {spec.outputs.length === 0 ? (
        <Handle type="source" position={Position.Right} />
      ) : (
        spec.outputs.map((output, index) => {
          const top = `${((index + 1) / (spec.outputs.length + 1)) * 100}%`;
          return (
            <div key={output}>
              <Handle id={output} type="source" position={Position.Right} style={{ top }} />
              <span className="pointer-events-none absolute left-full ml-2.5 -translate-y-1/2 text-[11px] font-medium text-ash" style={{ top }}>
                {OUTPUT_LABELS[output] ?? output}
              </span>
            </div>
          );
        })
      )}
    </div>
  );
});
ForgeNode.displayName = "ForgeNode";
