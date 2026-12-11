import { Braces, CalendarClock, GitBranch, Globe, Hand, Hourglass, Sparkles, Webhook, type LucideIcon } from "lucide-react";
import type { NodeType } from "@flowforge/shared";
import type { NodeCategory } from "../lib/catalog";

export const NODE_ICONS: Readonly<Record<NodeType, LucideIcon>> = {
  "trigger.manual": Hand,
  "trigger.webhook": Webhook,
  "trigger.cron": CalendarClock,
  "action.http": Globe,
  "logic.condition": GitBranch,
  "transform.json": Braces,
  "ai.llm": Sparkles,
  "utility.wait": Hourglass,
};

/** Cor de cada família de nó (o laranja fica reservado para "em execução"). */
export const CATEGORY_TINT: Readonly<Record<NodeCategory, { text: string; chip: string; hex: string }>> = {
  trigger: { text: "text-brass", chip: "bg-brass/12 text-brass", hex: "#e3b24f" },
  action: { text: "text-steel", chip: "bg-steel/12 text-steel", hex: "#79a8e6" },
  logic: { text: "text-violet", chip: "bg-violet/12 text-violet", hex: "#b394ef" },
  data: { text: "text-frost", chip: "bg-frost/12 text-frost", hex: "#8ccbd9" },
  ai: { text: "text-orchid", chip: "bg-orchid/12 text-orchid", hex: "#e391c5" },
  utility: { text: "text-ash", chip: "bg-ash/12 text-ash", hex: "#929cad" },
};

/** Marca do FlowForge: um lingote em forma de seta, como metal saindo da forja. */
export const BrandMark = ({ size = 22 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8" fill="#262c37" />
    <path d="M7 11h18l-3 5H13l-2 5H7l3-5H7z" fill="#ff8a3d" />
  </svg>
);
