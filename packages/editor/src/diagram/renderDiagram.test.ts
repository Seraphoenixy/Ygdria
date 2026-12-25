// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import {
  preloadDiagram,
  prepareDiagram,
  renderDiagram,
  styleDiagram,
  warmFlowchart,
} from "./renderDiagram.js";
import { analyzeEdges } from "./flowRoutes.js";

const draw = vi.hoisted(() => vi.fn());
const loadElk = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@mermaid-js/layout-elk", () => ({
  default: [{ name: "elk", loader: loadElk }],
}));
vi.mock("mermaid", () => ({
  default: { registerLayoutLoaders: vi.fn(), initialize: vi.fn(), render: draw },
}));
const output = { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 5"/>' };

// 工程检查 图表布局预加载
it("preloads the flow layout once without drawing or loading it for sequence diagrams", async () => {
  await preloadDiagram("sequenceDiagram\nA->>B: read");
  expect(loadElk).not.toHaveBeenCalled();
  loadElk.mockRejectedValueOnce(new Error("unavailable"));
  await preloadDiagram("graph LR\nA --> B");
  expect(loadElk).toHaveBeenCalledTimes(1);
  await Promise.all([preloadDiagram(), preloadDiagram("flowchart TD\nA --> B")]);
  expect(loadElk).toHaveBeenCalledTimes(2);
  expect(draw).not.toHaveBeenCalled();
});

// 工程检查 文件选择期间的预加载取消
it("skips cancelled picker warmup and removes its hidden container after failure", async () => {
  draw.mockReset().mockRejectedValueOnce(new Error("unavailable"));
  const cancelled = new AbortController();
  cancelled.abort();
  await warmFlowchart(cancelled.signal);
  expect(draw).not.toHaveBeenCalled();
  const { signal } = new AbortController();
  await warmFlowchart(signal);
  expect(draw).toHaveBeenCalledTimes(1);
  const container = draw.mock.calls[0][2] as HTMLElement;
  expect(container.style.visibility).toBe("hidden");
  expect(container.isConnected).toBe(false);
  draw.mockResolvedValue(output);
  await renderDiagram("A", "light", {}, signal);
  expect(draw).toHaveBeenCalledTimes(2);
});

// 工程检查 图表调度取消
it("lets a queued cancellation stop the first note draw even with the modules loaded", async () => {
  await preloadDiagram();
  draw.mockReset().mockResolvedValue(output);
  const controller = new AbortController();
  const nextTurn = setTimeout(() => controller.abort(), 0);
  try {
    await expect(renderDiagram("note", "light", {}, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(draw).not.toHaveBeenCalled();
  } finally {
    clearTimeout(nextTurn);
  }
});

// REQ-061
it("starts the first Reader draw immediately and yields before the following draw", async () => {
  await preloadDiagram();
  draw.mockReset().mockResolvedValue(output);
  const controller = new AbortController();
  const nextTurn = setTimeout(() => controller.abort(), 0);
  try {
    const first = renderDiagram("first", "light", {}, controller.signal, "reader");
    const next = renderDiagram("next", "light", {}, controller.signal, "reader");
    await expect(first).resolves.toMatchObject({ width: 4 });
    await expect(next).rejects.toMatchObject({ name: "AbortError" });
    expect(draw).toHaveBeenCalledTimes(1);
  } finally {
    clearTimeout(nextTurn);
  }
});

// REQ-061
it("shares first-page preparation with the mounted view and aborts abandoned preparation", async () => {
  draw.mockReset().mockResolvedValue(output);
  const doc = {};
  const { signal } = new AbortController();
  const cancel = prepareDiagram("skipped", doc);
  cancel();
  const stop = prepareDiagram("first", doc);
  const task = renderDiagram("first", "light", doc, signal);
  stop();
  const image = await task;
  expect(renderDiagram("first", "light", doc, signal)).toBe(image);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(draw.mock.calls[0][1]).toBe("first");
});

// 工程检查 图表结果复用
it("shares queued and completed diagrams within one document and theme", async () => {
  draw.mockReset().mockResolvedValue(output);
  const doc = {};
  const first = new AbortController();
  const { signal } = new AbortController();
  const task = renderDiagram("A", "light", doc, first.signal);
  const second = renderDiagram("A", "light", doc, signal);
  first.abort();
  expect(second).toBe(task);
  const image = await second;
  expect(renderDiagram("A", "light", doc, signal)).toBe(image);
  expect(draw).toHaveBeenCalledTimes(1);
  await renderDiagram("A", "dark", doc, signal);
  await renderDiagram("A", "dark", {}, signal);
  await renderDiagram("B", "dark", doc, signal);
  expect(draw).toHaveBeenCalledTimes(4);
});

// REQ-048
it("skips abandoned work, retries failures and bounds retained previews", async () => {
  draw.mockReset().mockRejectedValueOnce(new Error("parse")).mockResolvedValue(output);
  const doc = {};
  const cancelled = new AbortController();
  const old = renderDiagram("old", "light", doc, cancelled.signal);
  cancelled.abort();
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
  expect(draw).not.toHaveBeenCalled();
  const { signal } = new AbortController();
  const render = (code: string) => renderDiagram(code, "light", doc, signal);
  await expect(render("A")).rejects.toThrow("parse");
  await render("A");
  for (let i = 0; i < 12; i++) await render(String(i));
  await render("A");
  expect(draw).toHaveBeenCalledTimes(15);
});

const needsSeparateEdges = (edges: Parameters<typeof analyzeEdges>[0]) =>
  analyzeEdges(edges).needsSeparateEdges;

function readDiagram(contents: string, attributes = 'class="flowchart" id="diagram1"') {
  const { svg } = styleDiagram(
    `<svg xmlns="http://www.w3.org/2000/svg" ${attributes} viewBox="0 0 320 240">${contents}</svg>`,
    {
      fontFamily: "sans-serif",
      surface: "white",
      panel: "white",
      text: "black",
      muted: "gray",
      border: "silver",
      borderStrong: "gray",
      outline: "slategray",
    },
  );
  return new DOMParser().parseFromString(svg, "image/svg+xml");
}

// REQ-048、REQ-061
it("aligns stacked layer containers and preserves adjacent support groups", () => {
  const layer = (x: number, y: number, width: number) => `
    <g class="root" transform="translate(${x},${y})">
      <g class="cluster"><rect x="0" y="0" width="${width}" height="80"/>
        <g class="cluster-label" transform="translate(${width / 2 - 20},5)"/>
      </g>
      <g class="nodes"><g class="node" transform="translate(60,45)">
        <rect class="label-container" width="70" x="-35"/>
      </g></g>
    </g>`;
  const groups = `<g class="nodes">${layer(70, 0, 120)}${layer(0, 100, 120)}${layer(140, 100, 120)}</g>`;
  const graph = groups + '<path data-edge="true" class="edge-thickness-invisible"/>';
  const xml = readDiagram(graph);
  expect(
    Array.from(xml.querySelectorAll(".cluster > rect"), (r) => r.getAttribute("width")),
  ).toEqual(["260", "120", "120"]);
  expect(xml.querySelector(".cluster > rect")?.getAttribute("x")).toBe("-70");
  expect(xml.querySelector("rect.label-container")?.getAttribute("width")).toBe("228");
  const connected = readDiagram(graph + '<path data-edge="true" class="flowchart-link"/>');
  expect(connected.querySelector(".cluster > rect")?.getAttribute("width")).toBe("120");
});

// REQ-048、REQ-061
it("moves a group label away from a vertical connector without changing the connector", () => {
  const points = btoa(
    JSON.stringify([
      { x: 150, y: 0 },
      { x: 150, y: 90 },
    ]),
  );
  const input = `<g class="cluster"><rect x="0" y="20" width="300" height="200"/>
    <g class="cluster-label" transform="translate(110, 30)"><text>Group</text></g></g>
    <path class="flowchart-link" data-points="${points}" d="M150,0L150,90"/>`;
  const xml = readDiagram(input);
  expect(xml.querySelector(".cluster-label")?.getAttribute("transform")).toBe(
    "translate(35,30) scale(1)",
  );
  expect(xml.querySelector("path")?.getAttribute("d")).toBe("M150,0L150,90");
  const unmeasured = readDiagram(input.replace(points, "?"));
  expect(unmeasured.querySelector(".cluster-label")?.getAttribute("transform")).toBe(
    "translate(110, 30)",
  );
});

// REQ-048、REQ-061
it("preserves explicit colors and named classes", () => {
  const xml =
    readDiagram(`<g class="node default"><rect class="label-container" style="fill:red;stroke:green"/></g>
    <g class="node default custom"><rect class="label-container"/></g>`);
  expect(xml.querySelector("rect")?.style.fill).toBe("red");
  expect(xml.querySelector("rect")?.style.stroke).toBe("green");
  expect(xml.querySelector(".custom rect")?.hasAttribute("style")).toBe(false);
});

// REQ-048、REQ-061
it("aligns only the label contents and preserves the original node and path coordinates", () => {
  const points = btoa(
    JSON.stringify([
      { x: 60, y: 36 },
      { x: 164, y: 36 },
    ]),
  );
  const input = `<g class="node default" transform="translate(40,36)"><rect class="label-container" width="40" height="24"/></g>
    <path class="flowchart-link" data-id="ab" d="M60,36L160,36" data-points="${points}"/>
    <g class="edgeLabel" transform="translate(112, 45.5)"><g class="label" data-id="ab">
      <g><rect class="background" width="36" height="28"/><text>OK</text></g>
    </g></g>`;
  const xml = readDiagram(input);
  expect(xml.querySelector(".edgeLabel")?.getAttribute("transform")).toBe("translate(112, 45.5)");
  expect(xml.querySelector<SVGGElement>(".label > g")?.style.translate).toBe("0 -9.5px");
  expect(xml.querySelector(".node")?.getAttribute("transform")).toBe("translate(40,36)");
  expect(xml.querySelector("path")?.getAttribute("d")).toBe("M60,36L160,36");
  expect(xml.querySelector("path")?.getAttribute("data-points")).toBe(points);
  const distant = readDiagram(input.replace("45.5", "75"));
  expect(distant.querySelector(".label > g")?.hasAttribute("style")).toBe(false);
});

// REQ-048、REQ-061
it("keeps the start and end marker tips fixed and leaves non-arrow markers alone", () => {
  const xml =
    readDiagram(`<marker id="a-pointStart" viewBox="0 0 10 10" refX="4.5" markerWidth="8"/>
    <marker id="a-pointEnd" viewBox="0 0 10 10" refX="5" markerWidth="8"/>
    <marker id="a-circleEnd" markerWidth="12" refX="3"/>`);
  const [start, end, circle] = xml.querySelectorAll("marker");
  expect(start.getAttribute("refX")).toBe("3.6");
  expect(end.getAttribute("refX")).toBe("6");
  expect(end.getAttribute("markerWidth")).toBe("10");
  expect(circle.getAttribute("markerWidth")).toBe("12");
  expect(circle.getAttribute("refX")).toBe("3");
});

// REQ-048、REQ-061
it("preserves native loop geometry, markers, and the diagram viewBox", () => {
  const d = "M 100,40 C 160,30 160,70 100,60";
  const xml = readDiagram(
    `<path data-et="message" data-from="A" data-to="A" d="${d}" marker-end="url(#arrow)"/>`,
    'aria-roledescription="sequence" id="diagram1"',
  );
  expect(xml.querySelector("path")?.getAttribute("d")).toBe(d);
  expect(xml.querySelector("path")?.getAttribute("marker-end")).toBe("url(#arrow)");
  expect(xml.documentElement.getAttribute("viewBox")).toBe("0 0 320 240");
});

// REQ-048、REQ-061
it("uses common ports for branches but separates reverse and parallel connections", () => {
  const link = { id: "ab", start: "A", end: "B" };
  expect(needsSeparateEdges([link, { id: "ac", start: "A", end: "C" }])).toBe(false);
  expect(needsSeparateEdges([link, { id: "cb", start: "C", end: "B" }])).toBe(false);
  expect(needsSeparateEdges([link, { id: "ba", start: "B", end: "A" }])).toBe(true);
  expect(needsSeparateEdges([link, { ...link, id: "ab2" }])).toBe(true);
});

// REQ-048、REQ-061
it("separates multi-step return edges without treating a converging DAG as a cycle", () => {
  const edge = (start: string, end: string) => ({ id: start + end, start, end });
  const chain = [edge("A", "B"), edge("B", "C"), edge("C", "D")];
  expect(needsSeparateEdges(chain)).toBe(false);
  expect(needsSeparateEdges([...chain, edge("A", "D")])).toBe(false);
  expect(needsSeparateEdges([...chain, edge("D", "A")])).toBe(true);
  expect(needsSeparateEdges([...chain, edge("D", "B")])).toBe(true);
  expect(needsSeparateEdges([edge("A", "A"), ...chain])).toBe(false);
});
