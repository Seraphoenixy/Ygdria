// @vitest-environment happy-dom
import { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useNotePosition } from "./useNotePosition";

let root: Root;
let height = 50;
let hook: ReturnType<typeof useNotePosition>;
const key = "ygdria.position.test";

function Reader({
  id = "test",
  site,
  editing = false,
  snippet,
  tables,
  backlink,
}: {
  id?: string;
  site?: string;
  editing?: boolean;
  snippet?: string;
  tables?: boolean;
  backlink?: boolean;
}) {
  hook = useNotePosition(id, editing, snippet, site);
  const editor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dom = editor.current!;
    if (backlink) {
      hook.backlinkRequest.current = { sourceId: "test", targetId: "target", occurrence: 1 };
      for (const noteId of ["target", "other", "target"]) {
        const link = document.createElement("span");
        link.className = "note-reference";
        link.dataset.noteId = noteId;
        dom.appendChild(link);
      }
    }
    const area = hook.documentScrollRef.current!;
    Array.from(dom.children).forEach((child, index) => {
      child.getBoundingClientRect = () => {
        const size = area.classList.contains("restore-pixels") ? 100 : height;
        return new DOMRect(0, index * size - area.scrollTop, 400, size);
      };
    });
    hook.handleEditorReady({
      view: { dom },
      isEditable: false,
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as NonNullable<typeof hook.activeEditor>);
  }, []);
  return (
    <div ref={hook.documentScrollRef}>
      <div className="ygdria-deferred-layout">
        <div className="ygdria-editor" ref={editor}>
          {Array.from({ length: 10 }, (_, index) => (
            <p className={tables ? "tableWrapper" : undefined} key={index}>
              {index}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}

async function open(snippet?: string, tables = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Reader snippet={snippet} tables={tables} />));
  return hook.documentScrollRef.current!;
}

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.removeItem(key);
  localStorage.removeItem("ygdria.position.other");
  height = 50;
  vi.unstubAllGlobals();
});

// REQ-173、REQ-189
it("同一笔记标识在两个站点分别恢复阅读位置", async () => {
  const area = await open();
  const first = "https://notes.example/a";
  const second = "https://notes.example/b";
  const storage = (site: string) => "ygdria.position." + encodeURIComponent(site) + ":test";
  try {
    localStorage.setItem(storage(first), JSON.stringify({ top: 60, left: 0, block: { index: 1, offset: -10 } }));
    localStorage.setItem(storage(second), JSON.stringify({ top: 140, left: 0, block: { index: 2, offset: -40 } }));
    for (const [site, top] of [[first, 60], [second, 140], [first, 60]] as const) {
      await act(async () => root.render(<Reader site={site} />));
      expect(area.scrollTop).toBe(top);
    }
    await act(async () => root.render(<Reader site="https://notes.example/new" />));
    expect(area.scrollTop).toBe(0);
    await act(async () => root.render(<Reader />));
  } finally {
    localStorage.removeItem(storage("https://notes.example/new"));
    localStorage.removeItem(storage(first));
    localStorage.removeItem(storage(second));
  }
});

// REQ-124、REQ-189
it("keeps the same paragraph visible across height changes", async () => {
  const area = await open();
  area.scrollTop = 217;
  await act(async () => {
    hook.capture();
    height = 30;
    root.render(<Reader id="test" editing={true} />);
  });
  expect(area.scrollTop).toBe(137);
});

// REQ-116
it("centers the requested occurrence instead of restoring the previous reading position", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(key, JSON.stringify({ top: 300, left: 0 }));
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Reader backlink />));
  const references = document.querySelectorAll(".note-reference");
  expect(scroll.mock.contexts[0]).toBe(references[2]);
  expect(document.querySelector(".backlink-target")).toBe(references[2]);
  expect(hook.backlinkRequest.current).toBeNull();
  scroll.mockRestore();
});

// REQ-124、REQ-173
it("restores the same block and offset when preceding blocks change height", async () => {
  const area = await open();
  area.scrollTop = 217;
  area.dispatchEvent(new Event("scroll"));
  await act(async () => root.unmount());
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    block: { index: 4, offset: -17 },
  });
  height = 80;
  expect((await open()).scrollTop).toBe(337);
});

// REQ-124
it("measures only the last scroll position of a frame", async () => {
  const area = await open();
  const read = vi.spyOn(area, "getBoundingClientRect");
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  for (const top of [100, 150, 210]) {
    area.scrollTop = top;
    area.dispatchEvent(new Event("scroll"));
  }
  expect(read).not.toHaveBeenCalled();
  expect(frames).toHaveLength(1);
  frames[0](0);
  expect(read).toHaveBeenCalledOnce();
});

// REQ-124
it("converts legacy pixels using the full layout", async () => {
  localStorage.setItem(key, JSON.stringify({ top: 415, left: 2 }));
  const area = await open();
  expect(area.scrollTop).toBe(215);
  expect(area.scrollLeft).toBe(2);
  expect(area.classList.contains("restore-pixels")).toBe(false);
});

// REQ-123、REQ-124
it("anchors the child note list to the final block", async () => {
  const area = await open();
  area.scrollTop = 620;
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    block: { index: 9, offset: -170 },
  });
});

// REQ-124
it("reveals a tall block before applying its internal offset", async () => {
  let nextFrame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 1;
  });
  localStorage.setItem(
    key,
    JSON.stringify({ top: 495, left: 0, block: { index: 4, offset: -95 } }),
  );
  const area = await open();
  expect(area.scrollTop).toBe(200);
  height = 100;
  nextFrame(0);
  expect(area.scrollTop).toBe(495);
});

// REQ-116
it("leaves the initial scroll position to search navigation", async () => {
  localStorage.setItem(
    key,
    JSON.stringify({ top: 315, left: 0, block: { index: 3, offset: -15 } }),
  );
  expect((await open("needle")).scrollTop).toBe(0);
});

// REQ-124
it("tracks delayed table measurements until the reader scrolls", async () => {
  let nextFrame!: FrameRequestCallback;
  const cancel = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 42;
  });
  localStorage.setItem(
    key,
    JSON.stringify({ top: 217, left: 0, block: { index: 4, offset: -17 } }),
  );
  const area = await open(undefined, true);
  expect(area.scrollTop).toBe(217);
  height = 80;
  nextFrame(0);
  expect(area.scrollTop).toBe(337);
  height = 100;
  nextFrame(16);
  expect(area.scrollTop).toBe(417);
  area.dispatchEvent(new Event("wheel"));
  expect(cancel).toHaveBeenCalledWith(42);
});
