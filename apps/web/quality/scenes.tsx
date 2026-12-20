import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import type { YgdriaClient } from "@ygdria/api-client";
import { YgdriaEditor } from "@ygdria/editor";
import { SearchPage } from "../src/features/workspace/SearchPage";
import { DataHealthCheck, useDataHealth } from "../src/features/settings/DataHealthCheck";
import { PhoneWorkspace } from "./PhoneWorkspace";
import { GraphView } from "../src/components/graph/GraphView";
import { graphClient } from "./graphFixture";
import "./scenes.css";

const scene = location.hash.slice(1);
const phone = scene.endsWith("-phone");
document.documentElement.classList.toggle("phone", phone);
document.documentElement.dataset.theme =
  phone && scene !== "home-phone" && scene !== "editing-phone" ? "dark" : "light";
const date = new Date(2026, 5, 12, 10, 30);
const fixture = {
  getServerUrl: () => "fixture",
  tagStats: async () => [{ tag: "软件工程", count: 32 }],
  searchPage: async () => ({
    total: 32,
    hasMore: true,
    items: Array.from({ length: 30 }, (_, i) => ({
      noteId: String(i),
      title: `SWE-${120 + i} · 软件安全审计`,
      updatedAt: date.toISOString(),
      tags: ["软件工程", "审计"],
      snippet: "检查软件安全要求与验证记录，核对<mark>危险分析</mark>的适用范围。",
    })),
  }),
  maintenanceStatus: async () => ({
    task: {
      id: "fixture",
      kind: "health-check",
      status: "succeeded",
      completedAt: date.getTime(),
      result: {
        health: {
          notes: 1200,
          protectedNotes: 2,
          revisions: 1600,
          placements: 1234,
          indexedNotes: 1197,
          attachments: 80,
          issues: [
            { kind: "attachment-file-missing", count: 2 },
            { kind: "han-index-mismatch", count: 3 },
          ],
        },
      },
    },
  }),
} as unknown as YgdriaClient;

const cell = (text: string, colspan = 1) => ({
  type: colspan > 1 ? "tableHeader" : "tableCell",
  attrs: { colspan },
  content: [
    {
      type: "paragraph",
      content: text ? [{ type: "text", text }] : [],
    },
  ],
});
const row = ([requirement, code, ...cells]: string[]) => ({
  type: "tableRow",
  content: (phone ? [code, requirement, ...cells] : [requirement, code, ...cells]).map((text) =>
    cell(text),
  ),
});
const content = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "审计范围包括软件安全要求、验证证据及审计记录。" }],
    },
    {
      type: "table",
      content: [
        { type: "tableRow", content: [cell("软件开发过程审计", 5)] },
        row([
          "要求文本",
          "编号",
          "验证任务",
          "是否符合（完全符合、部分符合、不符合、不适用）",
          "证据与说明",
        ]),
        ...Array.from({ length: 32 }, (_, i) =>
          row([
            "记录软件危险分析过程和适用的验证要求，保留审计证据。",
            "SWE-" + (120 + i),
            i % 2
              ? "复核需求和测试用例的双向追溯关系，确认所有变更均已评估。"
              : "核实分析记录包含已识别的危险、相关设计决策以及安全控制措施。",
            "",
            "",
          ]),
        ),
        row(["参考资料", "URL", "https://example.org/" + "reference/".repeat(20), "", ""]),
      ],
    },
  ],
};

function Health() {
  const health = useDataHealth(fixture);
  return (
    <article className="settings-page">
      <DataHealthCheck locale="zh-CN" health={health} />
    </article>
  );
}

function pane() {
  if (scene.startsWith("graph"))
    return <GraphView client={graphClient} locale="zh-CN" onOpenNote={() => {}} />;
  if (["home-phone", "tabs-phone", "editing-phone"].includes(scene)) return <PhoneWorkspace />;
  if (scene === "health") return <Health />;
  if (scene.startsWith("search"))
    return (
      <SearchPage
        client={fixture}
        locale="zh-CN"
        isActive
        preset={{ placementId: "branch", tag: "软件工程" }}
        onOpenNote={() => {}}
        tree={[
          {
            placementId: "branch",
            noteId: "branch",
            title: "软件工程手册",
            position: 0,
            parentPlacementId: "root",
          },
        ]}
      />
    );
  return (
    <article className="note-content">
      <h1>软件危险开发过程审计</h1>
      <YgdriaEditor readOnly locale="zh-CN" content={content} />
    </article>
  );
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function settle() {
  await frame();
  await document.fonts.ready;
  await frame();
  await frame();
}
async function waitFor<T extends HTMLElement>(selector: string) {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const node = document.querySelector<T>(selector);
    if (node) return node;
    await frame();
  }
  throw new Error("Missing element " + selector);
}
function check(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function run() {
  await document.fonts.load(
    '500 16px "Noto Sans SC Variable"',
    "审计软件危险开发过程工作记录验证任务是否符合证据说明编号SWE-134",
  );
  createRoot(document.querySelector("#root")!).render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <div className="document-scroll quality-pane">{pane()}</div>
    </QueryClientProvider>,
  );
  const area = await waitFor(".quality-pane");
  if (scene.startsWith("graph")) {
    const isolated = await waitFor<HTMLButtonElement>(".graph-isolated");
    if (scene === "graph-tree") {
      (await waitFor<HTMLButtonElement>(".graph-modes button:last-child")).click();
      await waitFor(".graph-tree-node");
      check(!area.textContent?.includes("技术评审"), "Protected note title exposed");
    } else {
      isolated.click();
      await waitFor('.graph-isolated[aria-pressed="false"]');
      check(area.querySelector(".graph-stats")!.textContent!.includes("42"), "Isolated count");
      isolated.click();
      await waitFor('.graph-isolated[aria-pressed="true"]');
      await waitFor('.graph-canvas[aria-busy="false"]');
      await settle();
      const zoom = await waitFor(".graph-zoom span");
      const initial = zoom.textContent;
      const canvas = await waitFor<HTMLCanvasElement>(".graph-canvas");
      const ctx = canvas.getContext("2d")!;
      const clear = ctx.clearRect;
      let paints = 0;
      ctx.clearRect = function (...args) {
        paints++;
        clear.apply(this, args);
      };
      try {
        for (let i = 0; i < 8; i++) {
          canvas.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -12 }));
        }
        await settle();
        check(paints === 1 && zoom.textContent !== initial, "Wheel inputs did not share a paint");
      } finally {
        ctx.clearRect = clear;
      }
      (await waitFor<HTMLButtonElement>(".graph-zoom button:nth-of-type(3)")).click();
      await settle();
      (await waitFor<HTMLButtonElement>(".graph-zoom button:nth-of-type(2)")).click();
      await settle();
      check(zoom.textContent !== initial, "Zoom did not change");
      (await waitFor<HTMLButtonElement>(".graph-zoom button:nth-of-type(3)")).click();
      await settle();
      check(zoom.textContent === initial, "Fit did not restore initial zoom");
      if (phone) check(isolated.offsetHeight >= 44, "Graph control below touch target size");
    }
  } else if (["home-phone", "tabs-phone", "editing-phone"].includes(scene)) {
    await waitFor(".nts-row");
    check(document.querySelectorAll(".mobile-tab").length === 5, "Missing mobile destinations");
    check(!document.querySelector(".note-tabs"), "Desktop tab row rendered on phone");
    if (scene !== "home-phone") {
      (await waitFor<HTMLElement>(".nts-row:nth-child(2)")).click();
      await waitFor(".ygdria-editor .table-reading-tools");
      const edit = await waitFor<HTMLButtonElement>(".note-mode-action");
      if (scene === "editing-phone") {
        const more = await waitFor<HTMLButtonElement>(".toolbar-more-trigger");
        for (const width of ["full", "auto"]) {
          more.click();
          const option = await waitFor<HTMLButtonElement>(
            `.mobile-sheet[open] .note-width-options button[value="${width}"]`,
          );
          check(option.getAttribute("aria-checked") === "false", "Incorrect width selection");
          check(option.offsetHeight >= 44, "Width control below touch target size");
          option.click();
          const pane = await waitFor(`.document-scroll[data-note-width="${width}"]`);
          await settle();
          check(pane.scrollWidth === pane.clientWidth, "Note overflow on phone");
        }
        edit.click();
        await waitFor(".editor-toolbar[aria-hidden=false]");
        await settle();
        const tool = await waitFor<HTMLButtonElement>(".editor-toolbar-dropdown > button");
        tool.click();
        const panel = await waitFor(".editor-toolbar-dropdown-panel");
        await settle();
        check(
          panel.getBoundingClientRect().bottom <= tool.getBoundingClientRect().top,
          "Panel obscures formatting controls",
        );
        check(
          document.querySelector<HTMLElement>(".mobile-tab-bar")?.offsetHeight === 0,
          "Navigation covers editor",
        );
      } else {
        (await waitFor<HTMLButtonElement>(".mobile-tabs-trigger")).click();
        await waitFor(".mobile-sheet[open] .mobile-tab-row");
      }
    }
    await settle();
    const header = await waitFor(".note-toolbar");
    check(header.scrollWidth <= header.clientWidth + 1, "Mobile toolbar overflow");
  } else if (scene === "health") {
    await waitFor(".health-result li");
    check(area.querySelectorAll(".health-result li").length === 2, "Missing health findings");
  } else if (scene.startsWith("search")) {
    await waitFor(".search-result");
    const input = await waitFor<HTMLInputElement>(".search-page-input input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "危险分析",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await frame();
    input.form!.requestSubmit();
    await waitFor(".search-result mark");
    check(area.querySelectorAll(".search-result").length === 30, "Incorrect result count");
    check(area.querySelector(".search-more"), "Missing paging control");
    (document.activeElement as HTMLElement)?.blur();
  } else {
    const expand = await waitFor<HTMLButtonElement>('[data-table-action="expandTable"]');
    await settle();
    const header = await waitFor<HTMLTableRowElement>("tr[data-table-header]");
    check(header.rowIndex === 1, "Merged title frozen instead of labels");
    const widths = Array.from(header.cells, (cell) => cell.offsetWidth);
    const code = header.closest("table")!.rows[2].cells[phone ? 0 : 1].querySelector("p")!;
    const textRange = document.createRange();
    textRange.selectNodeContents(code);
    check(
      textRange.getClientRects().length === 1,
      "Identifier wrapped at a fractional column width",
    );
    check(
      widths[phone ? 1 : 0] > widths[3] && widths[2] > widths[3],
      "Empty column displaced body text",
    );
    if (scene === "frozen") {
      area.scrollTop = 480;
      await settle();
      check(
        Math.abs(header.getBoundingClientRect().top - area.getBoundingClientRect().top) < 2,
        "Header position changed",
      );
    } else if (phone) {
      expand.click();
      const body = await waitFor(".table-reading-body");
      const wrapper = await waitFor(".table-reading-body .tableWrapper");
      await waitFor(".table-reading-body tr[data-table-header]");
      await settle();
      check(wrapper.scrollWidth > wrapper.clientWidth, "Wide table not scrollable");
      const pin = await waitFor<HTMLButtonElement>(
        '.table-reading-body [data-table-action="freezeColumn"]',
      );
      check(!pin.hidden, "Missing first column control");
      pin.click();
      const first = wrapper.querySelector("tbody tr:nth-child(3) td")!;
      const x = first.getBoundingClientRect().left;
      wrapper.scrollLeft = wrapper
        .querySelector("tr[data-table-header]")!
        .children[1].getBoundingClientRect().width;
      body.scrollTop = 340;
      await settle();
      check(
        wrapper.scrollLeft > 0 && Math.abs(first.getBoundingClientRect().left - x) < 1,
        "First column moved",
      );
      check(body.clientWidth === body.scrollWidth, "Dialog overflow");
    } else {
      const prose = area.querySelector<HTMLElement>(".ygdria-editor > p")!;
      const title = area.querySelector("h1")!;
      const table = area.querySelector("table")!;
      const available = area.querySelector(".ygdria-rich-content")!.clientWidth;
      check(table.offsetWidth > prose.clientWidth, "Table failed to expand");
      for (const focus of [true, false]) {
        document.body.classList.toggle("reading-mode", focus);
        area.dataset.noteWidth = "full";
        await settle();
        const width = area.querySelector(".ygdria-rich-content")!.clientWidth;
        check(width > 832 && prose.clientWidth === width, "Full width limited");
        check(title.clientWidth === width && table.offsetWidth === width, "Full width misaligned");
        area.dataset.noteWidth = "auto";
        await settle();
        check(prose.clientWidth === (focus ? 760 : 832), "Automatic width changed");
        check(title.clientWidth === prose.clientWidth, "Note title misaligned");
      }
      check(table.offsetWidth === available, "Table width changed after restoring auto width");
    }
  }
  await settle();
  check(area.clientWidth === area.scrollWidth, "Page overflow");
  return { width: area.clientWidth, height: area.clientHeight, content: area.scrollHeight };
}

Object.assign(window, { sceneReady: run() });
