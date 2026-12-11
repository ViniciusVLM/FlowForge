/**
 * Problemas de validação do grafo. Cada código carrega os dados necessários
 * para que API e editor visual destaquem exatamente os nós/arestas envolvidos.
 */
export type ValidationIssue =
  | { readonly code: "DUPLICATE_NODE_ID"; readonly nodeId: string; readonly message: string }
  | { readonly code: "DUPLICATE_EDGE_ID"; readonly edgeId: string; readonly message: string }
  | {
      readonly code: "UNKNOWN_EDGE_ENDPOINT";
      readonly edgeId: string;
      readonly endpoint: "source" | "target";
      readonly nodeId: string;
      readonly message: string;
    }
  | { readonly code: "SELF_LOOP"; readonly edgeId: string; readonly nodeId: string; readonly message: string }
  | { readonly code: "DUPLICATE_CONNECTION"; readonly edgeIds: readonly string[]; readonly message: string }
  | { readonly code: "NO_TRIGGER"; readonly message: string }
  | { readonly code: "TRIGGER_HAS_INCOMING_EDGE"; readonly nodeId: string; readonly edgeId: string; readonly message: string }
  | {
      readonly code: "INVALID_SOURCE_HANDLE";
      readonly edgeId: string;
      readonly nodeId: string;
      readonly sourceHandle: string | undefined;
      readonly message: string;
    }
  | { readonly code: "UNREACHABLE_NODE"; readonly nodeId: string; readonly message: string }
  | {
      readonly code: "CYCLE_DETECTED";
      /** Todos os nós que participam de algum ciclo (ordem estável). */
      readonly nodeIds: readonly string[];
      /** Um ciclo concreto, fechado: `[a, b, c, a]`. */
      readonly cycle: readonly string[];
      readonly message: string;
    }
  | {
      readonly code: "INVALID_REFERENCE";
      readonly nodeId: string;
      readonly referencedNodeId: string;
      readonly expression: string;
      readonly reason: "UNKNOWN_NODE" | "NOT_UPSTREAM";
      readonly message: string;
    };

export type ValidationIssueCode = ValidationIssue["code"];

/** Erro lançado por `assertValidWorkflow`, agregando todos os problemas encontrados. */
export class WorkflowValidationError extends Error {
  override readonly name = "WorkflowValidationError";
  readonly issues: readonly ValidationIssue[];

  constructor(issues: readonly ValidationIssue[]) {
    super(
      `Workflow inválido (${issues.length} problema${issues.length === 1 ? "" : "s"}):\n` +
        issues.map((issue) => `  - [${issue.code}] ${issue.message}`).join("\n"),
    );
    this.issues = issues;
  }

  hasCode(code: ValidationIssueCode): boolean {
    return this.issues.some((issue) => issue.code === code);
  }
}

/** Erro de interpolação de variáveis em tempo de execução. */
export class InterpolationError extends Error {
  override readonly name = "InterpolationError";

  constructor(
    readonly code: "MISSING_NODE_OUTPUT" | "MISSING_PATH",
    readonly expression: string,
    message: string,
  ) {
    super(message);
  }
}
