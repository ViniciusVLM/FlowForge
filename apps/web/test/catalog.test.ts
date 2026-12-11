import { describe, expect, it } from "vitest";
import { NODE_TYPES, NodeSchema } from "@flowforge/shared";
import { CATEGORIES, isTrigger, NODE_SPECS, nextNodeId } from "../src/lib/catalog";

describe("catálogo de nós", () => {
  it("cobre todos os tipos do contrato, e a configuração padrão de cada um passa no schema compartilhado", () => {
    expect(Object.keys(NODE_SPECS).sort()).toEqual([...NODE_TYPES].sort());
    for (const type of NODE_TYPES) {
      const spec = NODE_SPECS[type];
      const parsed = NodeSchema.safeParse({ id: "x", type, label: spec.defaultLabel, position: { x: 0, y: 0 }, config: spec.defaultConfig });
      expect(parsed.success, `${type}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
      expect(CATEGORIES.some((category) => category.id === spec.category)).toBe(true);
      // Todo campo editável existe no schema do tipo (nenhum campo "fantasma" no formulário).
      for (const field of spec.fields) {
        const withField = NodeSchema.safeParse({
          id: "x",
          type,
          label: "l",
          position: { x: 0, y: 0 },
          config: { ...spec.defaultConfig, [field.key]: field.kind === "number" ? 1 : field.kind === "json" ? {} : field.kind === "select" ? field.options[0] : (spec.defaultConfig[field.key] ?? "abc") },
        });
        expect(withField.success, `${type}.${field.key}`).toBe(true);
      }
    }
  });

  it("gatilhos e saídas nomeadas", () => {
    expect(isTrigger("trigger.webhook")).toBe(true);
    expect(isTrigger("action.http")).toBe(false);
    expect(NODE_SPECS["logic.condition"].outputs).toEqual(["true", "false"]);
  });

  it("gera ids livres por tipo", () => {
    expect(nextNodeId("action.http", [])).toBe("http_1");
    expect(nextNodeId("action.http", ["http_1", "http_3"])).toBe("http_2");
  });
});
