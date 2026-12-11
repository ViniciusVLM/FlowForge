import type { DragEvent } from "react";
import { NODE_TYPES, type NodeType } from "@flowforge/shared";
import { CATEGORIES, specOf } from "../lib/catalog";
import { CATEGORY_TINT, NODE_ICONS } from "./icons";
import { cx } from "./ui";

export const DRAG_MIME = "application/x-flowforge-node";

export const Palette = ({ onAdd }: { onAdd: (type: NodeType) => void }) => {
  const onDragStart = (event: DragEvent<HTMLButtonElement>, type: NodeType) => {
    event.dataTransfer.setData(DRAG_MIME, type);
    event.dataTransfer.effectAllowed = "move";
  };

  return (
    <aside className="scroll-thin flex w-[248px] shrink-0 flex-col overflow-y-auto border-r border-seam bg-iron/60">
      <div className="px-4 pt-4 pb-2">
        <h2 className="text-[13px] font-semibold text-tin">Passos</h2>
        <p className="mt-0.5 text-[12px] text-slag">Arraste para o canvas ou clique para adicionar.</p>
      </div>
      {CATEGORIES.map((category) => {
        const types = NODE_TYPES.filter((type) => specOf(type).category === category.id);
        if (types.length === 0) return null;
        return (
          <section key={category.id} className="px-2 pb-2">
            <h3 className={cx("px-2 pt-3 pb-1.5 text-[12px] font-medium", CATEGORY_TINT[category.id].text)}>{category.title}</h3>
            <ul className="space-y-0.5">
              {types.map((type) => {
                const spec = specOf(type);
                const Icon = NODE_ICONS[type];
                return (
                  <li key={type}>
                    <button
                      type="button"
                      draggable
                      onDragStart={(event) => onDragStart(event, type)}
                      onClick={() => onAdd(type)}
                      className="group flex w-full cursor-grab items-start gap-2.5 rounded-md px-2 py-2 text-left transition-colors hover:bg-iron-2 active:cursor-grabbing"
                    >
                      <span className={cx("mt-0.5 grid size-7 shrink-0 place-items-center rounded-md", CATEGORY_TINT[spec.category].chip)}>
                        <Icon size={14} />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium text-tin">{spec.title}</span>
                        <span className="block text-[11.5px] leading-snug text-slag group-hover:text-ash">{spec.summary}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </aside>
  );
};
