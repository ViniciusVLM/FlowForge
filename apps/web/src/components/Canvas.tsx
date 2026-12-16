import { useCallback, useEffect, useMemo, useRef, type DragEvent } from "react";
import { Background, BackgroundVariant, Controls, MiniMap, ReactFlow, useNodesInitialized, useReactFlow, type NodeTypes } from "@xyflow/react";
import { Blocks, Sparkles } from "lucide-react";
import type { NodeType } from "@flowforge/shared";
import { NODE_TYPES } from "@flowforge/shared";
import { specOf } from "../lib/catalog";
import type { ForgeEdge, ForgeNode as ForgeNodeType } from "../lib/convert";
import { useEditor } from "../store";
import { ForgeNode } from "./ForgeNode";
import { CATEGORY_TINT } from "./icons";
import { DRAG_MIME } from "./Palette";
import { Button } from "./ui";

const nodeTypes: NodeTypes = { forge: ForgeNode as NodeTypes[string] };

const isNodeType = (value: string): value is NodeType => (NODE_TYPES as readonly string[]).includes(value);

export const Canvas = () => {
  const nodes = useEditor((s) => s.nodes);
  const edges = useEditor((s) => s.edges);
  const run = useEditor((s) => s.run);
  const invalidEdges = useEditor((s) => s.report.byEdge);
  const fitRequest = useEditor((s) => s.fitRequest);
  const applyNodeChanges = useEditor((s) => s.applyNodeChanges);
  const applyEdgeChanges = useEditor((s) => s.applyEdgeChanges);
  const connect = useEditor((s) => s.connect);
  const canConnect = useEditor((s) => s.canConnect);
  const addNode = useEditor((s) => s.addNode);
  const select = useEditor((s) => s.select);
  const loadSample = useEditor((s) => s.loadSample);
  const aiEnabled = useEditor((s) => s.aiEnabled);
  const openAi = useEditor((s) => s.setAiDialog);
  const flow = useReactFlow<ForgeNodeType, ForgeEdge>();

  // "Enquadrar tudo" depois que os nós foram medidos pelo React Flow (antes disso o
  // enquadramento usaria tamanhos zerados). Tenta por alguns quadros até conseguir.
  const measured = useNodesInitialized();
  const initialized = nodes.length > 0 && measured;
  const doneFit = useRef(0);
  useEffect(() => {
    if (fitRequest === 0 || !initialized || doneFit.current === fitRequest) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (left: number) => {
      timer = setTimeout(() => {
        if (cancelled) return;
        void flow.fitView({ padding: "64px", duration: 250, maxZoom: 1.1 }).then((ok) => {
          if (ok) doneFit.current = fitRequest;
          else if (left > 0 && !cancelled) attempt(left - 1);
        });
      }, 30);
    };
    attempt(20);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [fitRequest, initialized, flow]);

  // Arestas pintadas conforme a execução: quente (dados fluindo), concluída ou fria (ramo ignorado).
  const styledEdges = useMemo(
    () =>
      edges.map((edge) => {
        const source = run?.nodes[edge.source]?.status;
        const target = run?.nodes[edge.target]?.status;
        let className = "";
        if (invalidEdges.has(edge.id)) className = "edge-invalid";
        else if (target === "running" && source === "succeeded") className = "edge-hot";
        else if (source === "succeeded" && (target === "succeeded" || target === "failed")) className = "edge-done";
        else if (target === "skipped") className = "edge-cold";
        return { ...edge, className };
      }),
    [edges, run, invalidEdges],
  );

  const onDragOver = useCallback((event: DragEvent) => {
    if (!event.dataTransfer.types.includes(DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }, []);

  const onDrop = useCallback(
    (event: DragEvent) => {
      const type = event.dataTransfer.getData(DRAG_MIME);
      if (!isNodeType(type)) return;
      event.preventDefault();
      const point = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      addNode(type, { x: point.x - 118, y: point.y - 30 });
    },
    [flow, addNode],
  );

  return (
    <div className="relative min-w-0 flex-1" onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow<ForgeNodeType, ForgeEdge>
        nodes={nodes}
        edges={styledEdges}
        nodeTypes={nodeTypes}
        onNodesChange={applyNodeChanges}
        onEdgesChange={applyEdgeChanges}
        onConnect={connect}
        isValidConnection={canConnect}
        onSelectionChange={({ nodes: selected }) => select(selected.length === 1 ? (selected[0]?.id ?? null) : null)}
        deleteKeyCode={["Backspace", "Delete"]}
        minZoom={0.2}
        maxZoom={1.8}
        snapToGrid
        snapGrid={[10, 10]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.4} />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          nodeBorderRadius={6}
          nodeColor={(node) => {
            const status = run?.nodes[node.id]?.status;
            if (status === "running") return "#ff8a3d";
            if (status === "succeeded") return "#4fc1a6";
            if (status === "failed") return "#f0565b";
            const kind = (node as ForgeNodeType).data?.kind;
            return kind ? CATEGORY_TINT[specOf(kind).category].hex : "#3d4554";
          }}
        />
      </ReactFlow>

      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <div className="pointer-events-auto max-w-sm rounded-xl border border-seam bg-iron/90 p-6 text-center backdrop-blur">
            <Blocks className="mx-auto text-slag" size={28} />
            <h2 className="mt-3 text-[15px] font-semibold">Monte seu primeiro fluxo</h2>
            <p className="mt-1.5 text-[13px] text-ash">Arraste um gatilho da lista à esquerda e conecte os próximos passos. Ou comece por um exemplo que roda sem nenhuma API externa.</p>
            <div className="mt-4 flex justify-center gap-2">
              <Button variant="primary" onClick={loadSample}>
                Abrir exemplo
              </Button>
              {aiEnabled && (
                <Button icon={<Sparkles size={15} />} onClick={() => openAi(true)}>
                  Descrever com IA
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
