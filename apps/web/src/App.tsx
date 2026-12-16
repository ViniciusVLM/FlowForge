import { useEffect } from "react";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import type { NodeType } from "@flowforge/shared";
import { AiPromptDialog } from "./components/AiPromptDialog";
import { Canvas } from "./components/Canvas";
import { Inspector } from "./components/Inspector";
import { Palette } from "./components/Palette";
import { Toasts } from "./components/Toasts";
import { TopBar } from "./components/TopBar";
import { useEditor } from "./store";

const Workspace = () => {
  const addNode = useEditor((s) => s.addNode);
  const flow = useReactFlow();

  /** Clique na paleta: adiciona no centro da área visível, com um leve deslocamento a cada novo passo. */
  const addAtCenter = (type: NodeType) => {
    const pane = document.querySelector(".react-flow")?.getBoundingClientRect();
    const count = useEditor.getState().nodes.length;
    const center = pane ? { x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 } : { x: innerWidth / 2, y: innerHeight / 2 };
    const point = flow.screenToFlowPosition(center);
    addNode(type, { x: point.x - 118 + (count % 5) * 24, y: point.y - 30 + (count % 5) * 24 });
  };

  return (
    <div className="flex min-h-0 flex-1">
      <Palette onAdd={addAtCenter} />
      <Canvas />
      <Inspector />
    </div>
  );
};

export const App = () => {
  const init = useEditor((s) => s.init);

  useEffect(() => init(), [init]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const state = useEditor.getState();
      if (event.key === "s") {
        event.preventDefault();
        void state.save();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (state.report.ok && state.busy === null && state.nodes.length > 0) void state.execute();
      }
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (useEditor.getState().dirty) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);

  return (
    <ReactFlowProvider>
      <div className="flex h-full flex-col">
        <TopBar />
        <Workspace />
      </div>
      <AiPromptDialog />
      <Toasts />
    </ReactFlowProvider>
  );
};
