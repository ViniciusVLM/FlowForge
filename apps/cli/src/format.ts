import type { ExecutionPlan, RunEvent, RunResult, ValidationIssue } from "@flowforge/core";
import type { SchemaIssue } from "@flowforge/shared";

export type Style = "bold" | "dim" | "red" | "green" | "yellow" | "cyan" | "gray";

const ANSI: Record<Style, [number, number]> = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
  gray: [90, 39],
};

export type Paint = (style: Style, text: string) => string;

export const createPaint = (enabled: boolean): Paint =>
  enabled ? (style, text) => `\u001b[${ANSI[style][0]}m${text}\u001b[${ANSI[style][1]}m` : (_style, text) => text;

export const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`);

const truncate = (text: string, max = 160): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const formatPlan = (plan: ExecutionPlan, paint: Paint): string[] => [
  `${paint("bold", "Plano de execução")} ${paint("gray", `(${plan.layers.length} camadas · ${plan.order.length} nós)`)}`,
  ...plan.layers.map((layer, index) => {
    const parallel = layer.length > 1 ? paint("cyan", " ⇉ paralelo") : "";
    return `  ${paint("gray", `${String(index + 1).padStart(2)}.`)} ${layer.join(paint("gray", " | "))}${parallel}`;
  }),
];

export const formatSchemaIssues = (issues: readonly SchemaIssue[], paint: Paint): string[] => [
  paint("red", `✖ JSON fora do contrato do workflow (${issues.length} problema${issues.length === 1 ? "" : "s"}):`),
  ...issues.map((issue) => `  ${paint("yellow", issue.path || "(raiz)")}: ${issue.message}`),
];

export const formatValidationIssues = (issues: readonly ValidationIssue[], paint: Paint): string[] => [
  paint("red", `✖ Grafo inválido (${issues.length} problema${issues.length === 1 ? "" : "s"}):`),
  ...issues.map((issue) => `  ${paint("yellow", `[${issue.code}]`)} ${issue.message}`),
];

export const createEventFormatter = (startedAt: number, paint: Paint, verbose: boolean) => {
  const width = 18;
  const stamp = (at: number): string => paint("gray", `[${formatDuration(at - startedAt).padStart(7)}]`);
  return (event: RunEvent): string | undefined => {
    switch (event.type) {
      case "node.started":
        return `${stamp(event.at)} ${paint("cyan", "●")} ${event.nodeId.padEnd(width)} ${paint("gray", "iniciou")}`;
      case "node.succeeded": {
        const line = `${stamp(event.at)} ${paint("green", "✔")} ${event.nodeId.padEnd(width)} concluído em ${formatDuration(event.durationMs)}`;
        return verbose ? `${line}\n${" ".repeat(12)}${paint("gray", `→ ${truncate(JSON.stringify(event.output) ?? "undefined")}`)}` : line;
      }
      case "node.failed":
        return `${stamp(event.at)} ${paint("red", "✖")} ${event.nodeId.padEnd(width)} ${paint("red", `falhou: ${event.error.message}`)}`;
      case "node.skipped":
        return `${stamp(event.at)} ${paint("gray", "⤼")} ${paint("gray", `${event.nodeId.padEnd(width)} pulado (ramo inativo)`)}`;
      case "node.cancelled":
        return `${stamp(event.at)} ${paint("yellow", "■")} ${event.nodeId.padEnd(width)} ${paint("yellow", "cancelado")}`;
      case "node.restored":
        return `${stamp(event.at)} ${paint("gray", "↺")} ${paint("gray", `${event.nodeId.padEnd(width)} reaproveitado do checkpoint`)}`;
      case "run.started":
      case "run.finished":
        return undefined;
    }
  };
};

export const formatSummary = (result: RunResult, paint: Paint): string => {
  const counts = new Map<string, number>();
  for (const state of Object.values(result.nodes)) counts.set(state.status, (counts.get(state.status) ?? 0) + 1);
  const parts = [
    ["succeeded", "concluído(s)"],
    ["skipped", "pulado(s)"],
    ["failed", "com falha"],
    ["cancelled", "cancelado(s)"],
  ]
    .filter(([status]) => counts.has(status as string))
    .map(([status, label]) => `${counts.get(status as string)} ${label}`)
    .join(" · ");

  const headline =
    result.status === "succeeded"
      ? paint("green", `✔ Sucesso em ${formatDuration(result.durationMs)}`)
      : result.status === "failed"
        ? paint("red", `✖ Falhou no nó "${result.failedNodeId}" após ${formatDuration(result.durationMs)}`)
        : paint("yellow", `■ Cancelado após ${formatDuration(result.durationMs)}`);
  return `${headline} ${paint("gray", `· ${parts}`)}`;
};
