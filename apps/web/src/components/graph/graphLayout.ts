import {
  createSimulation,
  type LayoutPoint,
  type LayoutInput,
  type LayoutDrag,
  type LayoutFrame,
} from "./graphSimulation";
// Project only geometry and topology. Structured cloning preserves shared endpoints.
function layoutInput({ points, lines, aspect }: LayoutInput): LayoutInput {
  const geometry = points.map(({ x, y, degree, group }) => ({ x, y, degree, group }));
  const edges = lines.map(({ source, target }) => ({
    source: geometry[source.index!],
    target: geometry[target.index!],
  }));
  return { points: geometry, lines: edges, aspect };
}

export type GraphLayout = {
  drag: (point: LayoutPoint, fixed: boolean) => void;
  stop: () => void;
};

const WORKER_NODE_THRESHOLD = 60;

export function startLayout(input: LayoutInput, update: (settled: boolean) => void): GraphLayout {
  const { points } = input;
  const local = (): GraphLayout => {
    const sim = createSimulation(input);
    sim.on("tick", () => update(false)).on("end", () => update(true));
    return {
      drag(_, fixed) {
        sim.alphaTarget(fixed ? 0.22 : 0);
        if (fixed) sim.restart();
      },
      stop: () => sim.stop(),
    };
  };
  if (points.length < WORKER_NODE_THRESHOLD || typeof Worker === "undefined") return local();

  let worker: Worker;
  try {
    worker = new Worker(new URL("./graphLayout.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return local();
  }
  let fallback: GraphLayout | undefined;
  worker.onerror = (event) => {
    event.preventDefault();
    worker.terminate();
    fallback ??= local();
  };
  worker.onmessage = ({ data }: MessageEvent<LayoutFrame>) => {
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (point.fx != null) continue;
      point.x = data.positions[i * 2];
      point.y = data.positions[i * 2 + 1];
    }
    update(data.settled);
  };
  worker.postMessage(layoutInput(input));
  return {
    drag(point, fixed) {
      if (fallback) return fallback.drag(point, fixed);
      worker.postMessage({
        index: point.index!,
        x: point.x,
        y: point.y,
        fixed,
      } satisfies LayoutDrag);
    },
    stop() {
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      fallback?.stop();
    },
  };
}
