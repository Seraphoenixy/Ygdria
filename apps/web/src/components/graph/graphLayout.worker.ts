import {
  createSimulation,
  type LayoutInput,
  type LayoutDrag,
  type LayoutFrame,
} from "./graphSimulation";

self.onmessage = ({ data }: MessageEvent<LayoutInput>) => {
  const { points } = data;
  const sim = createSimulation(data).stop();
  let running = false;
  let firstBatch = true;
  // Keep the same cooling sequence as the main thread. Publish a snapshot per
  // time slice so multiple simulation steps can share one canvas paint without
  // flooding the main thread.
  function step() {
    const dragging = sim.alphaTarget() > 0;
    const budget = dragging ? 0 : firstBatch ? 36 : 18;
    firstBatch = false;
    const deadline = performance.now() + budget;
    do {
      sim.tick();
    } while (sim.alpha() >= sim.alphaMin() && performance.now() < deadline);
    const settled = sim.alpha() < sim.alphaMin();
    const positions = new Float64Array(points.length * 2);
    for (let i = 0; i < points.length; i++) {
      positions[2 * i] = points[i].x;
      positions[2 * i + 1] = points[i].y;
    }
    self.postMessage({ positions, settled } satisfies LayoutFrame, {
      transfer: [positions.buffer],
    });
    running = !settled;
    if (running) setTimeout(step, dragging ? 16 : 20);
  }
  self.onmessage = ({ data: { index, x, y, fixed } }: MessageEvent<LayoutDrag>) => {
    const point = points[index];
    point.x = x;
    point.y = y;
    point.fx = fixed ? x : null;
    point.fy = fixed ? y : null;
    sim.alphaTarget(fixed ? 0.22 : 0);
    if (!running && fixed) step();
  };
  step();
};
