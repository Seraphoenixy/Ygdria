// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { NoteInspector, type InspectorTab } from "./NoteInspector";

let root: Root;
let cache: QueryClient;

afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  cache.setQueryData(["relations", "a"], {
    outgoingLinks: [{ noteId: "b", title: "Target" }],
    backlinks: [
      { noteId: "c", title: "Source", occurrence: 0, label: "First" },
      { noteId: "c", title: "Source", occurrence: 1, label: "Second" },
    ],
  });
  cache.setQueryData(["relations", "b"], { outgoingLinks: [], backlinks: [] });
  const placementSize = vi.fn().mockResolvedValue({
    note: { totalBytes: 400, storedTotalBytes: 200 },
    subtree: { totalBytes: 400, storedTotalBytes: 200, noteCount: 1 },
  });
  const client = { placementSize } as unknown as YgdriaClient;
  const navigate = vi.fn();
  const openBacklink = vi.fn();

  function Workspace({ id, visible }: { id: string; visible: boolean }) {
    const [tab, setTab] = useState<InspectorTab>("outline");
    const documentScrollRef = useRef<HTMLDivElement>(null);
    return (
      <QueryClientProvider client={cache}>
        <div ref={documentScrollRef} className="document-scroll">
          <div className="ygdria-editor">
            <h1>Parent</h1>
            <h3>Repeated</h3>
            <h4>Nested</h4>
            <h1>Repeated</h1>
          </div>
          <div className="ygdria-document">
            <h2>Child preview</h2>
          </div>
        </div>
        <NoteInspector
          key={id}
          tab={tab}
          onTabChange={setTab}
          visible={visible}
          documentScrollRef={documentScrollRef}
          editorReady
          locked={false}
          markdownView={false}
          onNavigate={navigate}
          locale="en"
          client={client}
          placementId={"p-" + id}
          note={{ id, createdAt: "", updatedAt: "", version: 1 }}
          openNote={vi.fn()}
          openBacklink={openBacklink}
        />
      </QueryClientProvider>
    );
  }
  const render = async (id: string, visible = true) =>
    act(async () => root.render(<Workspace id={id} visible={visible} />));
  await render("a");
  return { render, placementSize, navigate, openBacklink };
}

// REQ-116、REQ-164
it("keeps the tab across notes, counts displayed links and loads sizes only on demand", async () => {
  const { render, placementSize, openBacklink } = await mount();
  const tabs = () => document.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  expect(tabs()[1].textContent).toBe("Links3");
  await act(async () => tabs()[1].click());
  await act(async () => document.querySelectorAll<HTMLElement>(".relation-context")[1].click());
  expect(openBacklink).toHaveBeenCalledWith("c", 1);
  await render("b");
  expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector(".inspector-count")).toBeNull();
  expect(placementSize).not.toHaveBeenCalled();
  await act(async () => {
    tabs()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(document.activeElement).toBe(tabs()[2]);
  expect(placementSize).toHaveBeenCalledExactlyOnceWith("p-b");
  await render("a", false);
  expect(placementSize).toHaveBeenCalledTimes(1);
  await render("a");
  expect(placementSize).toHaveBeenLastCalledWith("p-a");
});

// REQ-123、REQ-168
it("folds skipped levels, tracks live titles and navigates to the exact duplicate heading", async () => {
  const { navigate } = await mount();
  const jumps = () => document.querySelectorAll<HTMLButtonElement>(".outline-jump");
  const toggle = () => document.querySelector<HTMLButtonElement>(".outline-toggle")!;
  expect(jumps()).toHaveLength(4);
  await act(async () => toggle().click());
  expect(jumps()).toHaveLength(2);
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  const last = document.querySelectorAll("h1")[1];
  const scroll = vi.spyOn(last, "scrollIntoView");
  await act(async () => jumps()[1].click());
  expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
  expect(navigate).toHaveBeenCalledOnce();
  await act(async () => toggle().click());
  await act(async () => {
    last.textContent = "Updated";
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(jumps()[3].textContent).toBe("Updated");
});

// REQ-123
it("scrolls only the outline pane to reveal the current section", async () => {
  await mount();
  const area = document.querySelector<HTMLElement>(".document-scroll")!;
  const pane = document.querySelector<HTMLElement>(".inspector-body")!;
  const headings = document.querySelectorAll<HTMLElement>(".ygdria-editor > *");
  headings.forEach((heading, index) => {
    heading.getBoundingClientRect = () => new DOMRect(0, index * 100 - area.scrollTop, 100, 20);
  });
  Object.defineProperty(area, "scrollHeight", { value: 1000 });
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 200, 60);
  const row = document.querySelectorAll<HTMLElement>(".outline-jump")[2];
  row.getBoundingClientRect = () => new DOMRect(0, 70, 100, 30);
  await act(async () => {
    area.scrollTop = 210;
    area.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  expect(row.getAttribute("aria-current")).toBe("location");
  expect(pane.scrollTop).toBe(40);
  expect(area.scrollTop).toBe(210);
});
