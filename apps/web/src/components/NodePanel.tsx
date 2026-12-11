import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { specOf, type FieldSpec } from "../lib/catalog";
import type { ForgeNode } from "../lib/convert";
import { upstreamOf } from "../lib/graph";
import { useEditor } from "../store";
import { CATEGORY_TINT, NODE_ICONS } from "./icons";
import { Button, cx, Field, Input, Select, TextArea } from "./ui";

/** Campo JSON: edita como texto e só grava quando o conteúdo é JSON válido. */
const JsonField = ({ field, value, onChange }: { field: FieldSpec; value: unknown; onChange: (next: unknown) => void }) => {
  const serialized = value === undefined ? "" : JSON.stringify(value, null, 2);
  const [text, setText] = useState(serialized);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(serialized);
    setError(null);
  }, [serialized]);
  return (
    <Field label={field.label} help={field.help} error={error}>
      <TextArea
        mono
        invalid={error !== null}
        value={text}
        placeholder={"placeholder" in field ? field.placeholder : undefined}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (text.trim() === "") {
            setError(null);
            onChange(undefined);
            return;
          }
          try {
            onChange(JSON.parse(text));
            setError(null);
          } catch {
            setError("JSON inválido. Confira aspas e vírgulas.");
          }
        }}
      />
    </Field>
  );
};

const ConfigField = ({ field, config, onChange }: { field: FieldSpec; config: Readonly<Record<string, unknown>>; onChange: (key: string, value: unknown) => void }) => {
  const value = config[field.key];
  switch (field.kind) {
    case "select":
      return (
        <Field label={field.label} help={field.help}>
          <Select value={String(value ?? field.options[0])} onChange={(event) => onChange(field.key, event.target.value)}>
            {field.options.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </Select>
        </Field>
      );
    case "number":
      return (
        <Field label={field.label} help={field.help}>
          <Input
            type="number"
            value={value === undefined ? "" : String(value)}
            min={field.min}
            max={field.max}
            step={field.step}
            placeholder={field.placeholder}
            onChange={(event) => onChange(field.key, event.target.value === "" ? undefined : Number(event.target.value))}
          />
        </Field>
      );
    case "textarea":
      return (
        <Field label={field.label} help={field.help}>
          <TextArea mono={field.mono} value={String(value ?? "")} placeholder={field.placeholder} onChange={(event) => onChange(field.key, event.target.value || undefined)} />
        </Field>
      );
    case "json":
      return <JsonField field={field} value={value} onChange={(next) => onChange(field.key, next)} />;
    default:
      return (
        <Field label={field.label} help={field.help}>
          <Input mono={field.mono} value={String(value ?? "")} placeholder={field.placeholder} onChange={(event) => onChange(field.key, event.target.value || undefined)} />
        </Field>
      );
  }
};

const IdField = ({ node }: { node: ForgeNode }) => {
  const renameNode = useEditor((s) => s.renameNode);
  const [text, setText] = useState(node.id);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setText(node.id);
    setError(null);
  }, [node.id]);
  const commit = () => setError(renameNode(node.id, text.trim()));
  return (
    <Field label="Id" error={error} help="Usado para referenciar a saída deste passo, como {{id.campo}}.">
      <Input mono value={text} invalid={error !== null} onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => event.key === "Enter" && commit()} />
    </Field>
  );
};

export const NodePanel = ({ node }: { node: ForgeNode }) => {
  const updateNode = useEditor((s) => s.updateNode);
  const deleteNode = useEditor((s) => s.deleteNode);
  const edges = useEditor((s) => s.edges);
  const issues = useEditor((s) => s.report.byNode.get(node.id));
  const spec = specOf(node.data.kind);
  const Icon = NODE_ICONS[node.data.kind];
  const upstream = upstreamOf(edges, node.id);

  const setConfig = (key: string, value: unknown) => {
    const config: Record<string, unknown> = { ...node.data.config };
    if (value === undefined) delete config[key];
    else config[key] = value;
    updateNode(node.id, { config });
  };

  return (
    <div className="space-y-5 p-4">
      <div className="flex items-start gap-3">
        <span className={cx("grid size-9 shrink-0 place-items-center rounded-lg", CATEGORY_TINT[spec.category].chip)}>
          <Icon size={17} />
        </span>
        <div>
          <h2 className="text-[14px] font-semibold">{spec.title}</h2>
          <p className="text-[12.5px] text-ash">{spec.summary}</p>
        </div>
      </div>

      {issues && issues.length > 0 && (
        <ul className="space-y-1 rounded-md border border-scale/40 bg-scale/8 px-3 py-2 text-[12.5px] text-scale">
          {issues.map((issue, index) => (
            <li key={index}>{issue.message}</li>
          ))}
        </ul>
      )}

      <div className="space-y-3.5">
        <Field label="Nome do passo">
          <Input value={node.data.label} onChange={(event) => updateNode(node.id, { label: event.target.value })} />
        </Field>
        <IdField node={node} />
        {spec.fields.map((field) => (
          <ConfigField key={`${node.id}:${field.key}`} field={field} config={node.data.config} onChange={setConfig} />
        ))}
        {node.data.kind === "trigger.manual" && <p className="text-[12.5px] text-slag">Este passo não tem configuração: os dados de entrada vêm do payload informado ao executar.</p>}
      </div>

      {spec.category !== "trigger" && (
        <div>
          <h3 className="mb-1.5 text-[12px] font-medium text-ash">Dados disponíveis</h3>
          {upstream.length === 0 ? (
            <p className="text-[12.5px] text-slag">Conecte um passo anterior para usar a saída dele aqui.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {upstream.map((id) => (
                <button
                  key={id}
                  type="button"
                  title="Copiar referência"
                  onClick={() => void navigator.clipboard?.writeText(`{{${id}}}`)}
                  className="rounded border border-seam bg-anvil px-1.5 py-0.5 font-mono text-[11.5px] text-ash hover:border-seam-2 hover:text-tin"
                >
                  {`{{${id}}}`}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <Button variant="danger" icon={<Trash2 size={14} />} onClick={() => deleteNode(node.id)}>
        Remover passo
      </Button>
    </div>
  );
};
