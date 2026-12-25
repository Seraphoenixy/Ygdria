// @vitest-environment jsdom
import { act, createRef, useState, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Document } from "./Document";
import { FileTree, ReaderInspector } from "./Sidebar";
import { WorkspaceFrame } from "@ygdria/workspace-ui/WorkspaceFrame";
import type { Location } from "../api";
import { locale, tr } from "./i18n";

let root: Root;
let host: HTMLDivElement;
const view = createRef<HTMLDivElement>();
const open = vi.fn();
const onNavigate = vi.fn();
const scroll = vi.fn();
const list = vi.fn(async ({ file }: Location) => {
  if (file === "")
    return [
      { name: "docs", directory: true },
      { name: "readme.md", directory: false },
    ];
  if (file === "docs") return [{ name: "readme.md", directory: false }];
  throw new Error("Unavailable");
});

beforeEach(() => {
  localStorage.removeItem("sidebarWidth");
  localStorage.removeItem("outlineWidth");
  vi.stubGlobal("innerWidth", 1240);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("reader", { list });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scroll,
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.removeItem("sidebarWidth");
  localStorage.removeItem("outlineWidth");
  host.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const locations = new Map<string, Location>();
function render(file: string, source = "# Title", directory = "project", treeCollapsed = false) {
  const path = directory + "/" + file;
  const current = locations.get(path) ?? { root: directory, file };
  locations.set(path, current);
  return act(async () =>
    root.render(<Workspace current={current} source={source} treeCollapsed={treeCollapsed} />),
  );
}

function Workspace({
  current,
  source,
  treeCollapsed,
}: {
  current: Location;
  source: string;
  treeCollapsed: boolean;
}) {
  const [loaded, setLoaded] = useState<{ current: Location; source: string }>();
  const onReady = useCallback(() => setLoaded({ current, source }), [current, source]);
  return (
    <WorkspaceFrame
      locale={locale}
      treeCollapsed={treeCollapsed}
      inspectorCollapsed={false}
      hasWindowControls
      widthKeys={{ tree: "sidebarWidth", inspector: "outlineWidth" }}
    >
      <FileTree key={current.root} current={current} open={open} visible={!treeCollapsed} />
      <div ref={view}>
        <Document
          key={current.file}
          source={source}
          location={current}
          onLink={vi.fn()}
          onReady={onReady}
        />
      </div>
      <ReaderInspector
        current={current}
        documentScrollRef={view}
        onNavigate={onNavigate}
        ready={loaded?.current === current && loaded.source === source}
        visible
        tab="outline"
        onTabChange={vi.fn()}
        controls={null}
      />
    </WorkspaceFrame>
  );
}

const click = (selector: string) =>
  act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
const folder = '.tree-select-hit[aria-label="docs"]';
const currentFile = () => host.querySelector<HTMLElement>(".tree-item.active");
const jumps = () => host.querySelectorAll<HTMLButtonElement>(".outline-jump");

const divider = () => host.querySelector<HTMLElement>('[role="separator"]')!;
const sidebarWidth = () => host.querySelector("main")!.style.getPropertyValue("--tree-panel-width");
const outlineWidth = () =>
  host.querySelector("main")!.style.getPropertyValue("--inspector-panel-width");

function pointer(type: string, clientX: number, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  act(() => {
    divider().dispatchEvent(event);
  });
}

function viewport(width: number) {
  vi.stubGlobal("innerWidth", width);
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

// REQ-085、REQ-140
it("previews the drag, commits on release and restores the file tree width independently of the outline", async () => {
  await render("readme.md");
  expect(sidebarWidth()).toBe("248px");
  const capture = vi.fn();
  divider().setPointerCapture = capture;
  pointer("pointerdown", 250);
  expect(capture).toHaveBeenCalledWith(1);
  pointer("pointermove", 310);
  expect(sidebarWidth()).toBe("308px");
  expect(localStorage.getItem("sidebarWidth")).toBeNull();
  pointer("pointerup", 330);
  expect(sidebarWidth()).toBe("328px");
  expect(divider().getAttribute("aria-valuenow")).toBe("328");
  expect(outlineWidth()).toBe("211px");
  expect(sidebarWidth()).toBe("328px");
  await act(async () => root.render(null));
  await render("docs/readme.md");
  expect(sidebarWidth()).toBe("328px");
});

// REQ-085
it("bounds the panel without overwriting the preferred width on a narrow window", async () => {
  await render("readme.md");
  divider().setPointerCapture = vi.fn();
  pointer("pointerdown", 248);
  pointer("pointermove", 0);
  expect(sidebarWidth()).toBe("220px");
  pointer("pointerup", 900);
  expect(sidebarWidth()).toBe("420px");
  viewport(720);
  expect(sidebarWidth()).toBe("252px");
  expect(divider().getAttribute("aria-valuemax")).toBe("252");
  viewport(1240);
  expect(sidebarWidth()).toBe("420px");
});

// REQ-085、REQ-140
it("sizes the right panel in the opposite direction and releases its column on compact windows", async () => {
  await render("readme.md");
  const right = host.querySelector<HTMLElement>(".inspector-resizer")!;
  act(() => {
    right.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  });
  expect(outlineWidth()).toBe("219px");
  expect(sidebarWidth()).toBe("248px");
  expect(localStorage.getItem("outlineWidth")).toBe("219");
  viewport(900);
  expect(host.querySelector(".inspector-resizer")).toBeNull();
  viewport(1240);
  expect(outlineWidth()).toBe("219px");
});

// REQ-085
it("ignores other pointers and discards a cancelled drag", async () => {
  await render("readme.md");
  divider().setPointerCapture = vi.fn();
  for (const cancel of ["pointercancel", "lostpointercapture"]) {
    pointer("pointerdown", 248);
    pointer("pointermove", 315);
    pointer("pointerup", 400, 2);
    expect(sidebarWidth()).toBe("315px");
    pointer(cancel, 315);
    pointer("pointerup", 315);
    expect(sidebarWidth()).toBe("248px");
    expect(localStorage.getItem("sidebarWidth")).toBeNull();
  }
});

// REQ-085
it("supports arrow keys and restores adaptive defaults on double click", async () => {
  localStorage.setItem("sidebarWidth", "invalid");
  await render("readme.md");
  const key = (key: string, altKey = false) =>
    act(() => {
      divider().dispatchEvent(new KeyboardEvent("keydown", { key, altKey, bubbles: true }));
    });
  divider().focus();
  key("ArrowRight");
  expect(sidebarWidth()).toBe("256px");
  key("ArrowLeft", true);
  expect(sidebarWidth()).toBe("256px");
  key("ArrowLeft");
  expect(sidebarWidth()).toBe("248px");
  viewport(960);
  expect(sidebarWidth()).toBe("248px");
  act(() => {
    divider().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(sidebarWidth()).toBe("220px");
  expect(localStorage.getItem("sidebarWidth")).toBeNull();
  viewport(1240);
  expect(sidebarWidth()).toBe("248px");
});

// REQ-083
it("reveals the current file, expands directories on demand and never offers note actions", async () => {
  await render("readme.md");
  expect(list).toHaveBeenCalledExactlyOnceWith({ root: "project", file: "" });
  expect(currentFile()?.textContent).toBe("readme.md");
  await click(folder);
  expect(host.querySelector(folder)?.getAttribute("aria-expanded")).toBe("true");
  expect(list).toHaveBeenLastCalledWith({ root: "project", file: "docs" });
  const nested = ".tree-branch .tree-branch .tree-branch .tree-select-hit";
  await click(nested);
  expect(open).toHaveBeenCalledExactlyOnceWith({ root: "project", file: "docs/readme.md" });
  await click(folder);
  expect(host.querySelector(nested)).toBeNull();
  scroll.mockClear();
  await render("docs/readme.md");
  expect(host.querySelector(nested)?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelectorAll(".tree-item.active")).toHaveLength(1);
  expect(scroll.mock.instances).toContain(currentFile());
  expect(host.querySelector('.tree-add, .mobile-tree-more, [draggable="true"]')).toBeNull();
  await render("docs/readme.md", "# Other", "other");
  expect(list).toHaveBeenLastCalledWith({ root: "other", file: "docs" });
  await click(nested);
  expect(open).toHaveBeenLastCalledWith({ root: "other", file: "docs/readme.md" });
});

// REQ-083
it("discards stale directory results after the authorized root changes", async () => {
  let finish!: (entries: { name: string; directory: boolean }[]) => void;
  list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render("readme.md");
  await render("readme.md", "# Other", "other");
  await act(async () => finish([{ name: "old.md", directory: false }]));
  expect(host.querySelector(".note-tree")?.textContent).not.toContain("old.md");
  await click(".tree-item.active button");
  expect(open).toHaveBeenCalledExactlyOnceWith({ root: "other", file: "readme.md" });
});

// REQ-083
it("reveals the newly selected file only after returning to the file tree", async () => {
  await render("readme.md");
  scroll.mockClear();
  await render("docs/readme.md", "# Next", "project", true);
  expect(jumps()[0].textContent).toBe("Next");
  expect(scroll.mock.instances).not.toContain(currentFile());
  await render("docs/readme.md", "# Next");
  expect(scroll.mock.instances).toContain(currentFile());
  expect(host.querySelector(folder)?.getAttribute("aria-expanded")).toBe("true");
});

// REQ-083、REQ-118
it("shows an error for an unreadable directory and retries it on expansion", async () => {
  await render("readme.md");
  list.mockRejectedValueOnce(new Error("Access denied"));
  await click(folder);
  expect(host.querySelector(".note-tree p")?.textContent).toBe(tr("readerError"));
  expect(open).not.toHaveBeenCalled();
  await click(folder);
  await click(folder);
  expect(host.querySelector(".note-tree p")).toBeNull();
  expect(
    host.querySelector(".tree-branch .tree-branch .tree-branch .tree-label")?.textContent,
  ).toBe("readme.md");
});

// REQ-084
it("folds skipped heading levels, follows a hidden section and jumps to the exact duplicate", async () => {
  await render("readme.md", "# Parent\n\n### Same\n\n#### Nested\n\n# Same");
  const area = view.current!;
  Object.defineProperty(area, "scrollHeight", { value: 1000 });
  Object.defineProperty(area, "clientHeight", { value: 200 });
  const headings = area.querySelectorAll<HTMLElement>("[data-heading]");
  headings.forEach((heading, index) => {
    heading.getBoundingClientRect = () => new DOMRect(0, index * 100 - area.scrollTop, 100, 20);
  });
  area.scrollTop = 180;
  await act(async () => {
    area.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  expect(jumps()).toHaveLength(4);
  expect(jumps()[2].getAttribute("aria-current")).toBe("location");
  await click(".outline-toggle");
  expect(jumps()).toHaveLength(2);
  expect(jumps()[0].getAttribute("aria-current")).toBe("location");
  await act(async () => {
    area.scrollTop = 310;
    area.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  expect(jumps()[1].getAttribute("aria-current")).toBe("location");
  await render("readme.md", "# Parent\n\n### Same\n\n#### Nested\n\n# Same", "project", true);
  expect(area.scrollTop).toBe(310);
  expect(jumps()).toHaveLength(2);
  await act(async () => jumps()[1].click());
  expect(onNavigate).toHaveBeenCalledTimes(1);
  expect(scroll.mock.instances.at(-1)).toBe(headings[3]);
  expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "instant" });
});

// REQ-084
it("rebuilds the outline on reload and removes previous headings on file changes", async () => {
  await render("readme.md", "# Parent\n\n## Old");
  await click(".outline-toggle");
  await render("readme.md", "# Parent\n\n## New");
  expect(Array.from(jumps(), (item) => item.textContent)).toEqual(["Parent", "New"]);
  await render("docs/readme.md", "No heading");
  expect(jumps()).toHaveLength(0);
  expect(host.querySelector(".inspector-body p")?.textContent).toBe(tr("readerNoHeadings"));
});
