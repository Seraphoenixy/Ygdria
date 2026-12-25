// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { SyncConflictsDialog } from "./SyncConflictsDialog.js";
import type { SyncConflict } from "../../hooks/useSync.js";

const client = {} as Parameters<typeof SyncConflictsDialog>[0]["client"];
const remoteClient = {} as Parameters<typeof SyncConflictsDialog>[0]["remoteClient"];

function para(text: string) {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

function conflict(overrides: Partial<SyncConflict>): SyncConflict {
  return {
    noteId: "n1",
    peerId: "remote",
    direction: "upload",
    detectedAt: 0,
    title: "标题",
    noteType: "text",
    isProtected: false,
    mineContent: para("本机正文"),
    mineVersion: 2,
    mineUpdatedAt: 0,
    theirsUpdatedAt: 0,
    theirsVersion: 1,
    ...overrides,
  };
}

function renderDialog(conflicts: SyncConflict[]) {
  return renderToString(
    <SyncConflictsDialog
      conflicts={conflicts}
      client={client}
      remoteClient={remoteClient}
      locale="zh-CN"
      onResolve={() => {}}
      onClose={() => {}}
    />,
  );
}

describe("SyncConflictsDialog (SSR render)", () => {
  // REQ-051
  it("renders the title diff, direction legend and snapshot diff without any remote fetch", () => {
    const html = renderDialog([
      conflict({
        direction: "download",
        title: "本机标题",
        mineContent: para("本机正文"),
        theirsTitle: "远端标题",
        theirsContent: para("远端正文"),
        theirsVersion: 3,
      }),
    ]);
    expect(html).toContain("标题</span>");
    expect(html).toContain("远端标题");
    expect(html).toContain("本机正文");
    expect(html).toContain("远端正文");
    // Download direction swaps the legend wording; upload wording stays absent.
    expect(html).toContain("远端的修改");
    expect(html).toContain("本机的修改");
    expect(html).not.toContain("远端保留的版本");
  });

  // REQ-051
  it("keeps the upload legend and hides the no-difference hint when only the title changed", () => {
    const html = renderDialog([
      conflict({
        title: "新标题",
        mineContent: para("同一段正文"),
        theirsTitle: "旧标题",
        theirsContent: para("同一段正文"),
      }),
    ]);
    expect(html).toContain("远端保留的版本");
    expect(html).toContain("旧标题");
    expect(html).not.toContain("无差异");
  });

  // REQ-051、REQ-205
  it("falls back to the live remote fetch for legacy records without a snapshot", () => {
    const html = renderDialog([conflict({ theirsContent: undefined, theirsTitle: undefined })]);
    expect(html).toContain("正在加载");
    expect(html).not.toContain("本机正文");
  });
});

describe("SyncConflictsDialog resolution", () => {
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  async function mount(overrides: Partial<SyncConflict> = {}) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    root = createRoot(host);
    const getNote = vi.fn().mockResolvedValue({ version: 5 });
    const updateNote = vi.fn().mockResolvedValue({});
    const getRemoteNote = vi.fn();
    const onResolve = vi.fn();
    await act(async () => {
      root!.render(
        <SyncConflictsDialog
          conflicts={[
            conflict({ theirsTitle: "远端标题", theirsContent: para("远端正文"), ...overrides }),
          ]}
          client={{ getNote, updateNote }}
          remoteClient={{ getNote: getRemoteNote }}
          locale="zh-CN"
          onResolve={onResolve}
          onClose={vi.fn()}
        />,
      );
    });
    const button = (name: string) =>
      [...host.querySelectorAll("button")].find((item) => item.textContent === name);
    const click = (name: string) => act(async () => button(name)!.click());
    return { host, getNote, updateNote, onResolve, button, click };
  }

  const notFound = Object.assign(new Error("Not found"), { statusCode: 404 });

  // REQ-051
  it("按所选快照提交自定义属性，空对象可清除另一端的属性", async () => {
    const dialog = await mount({
      mineProperties: { tags: [], customProperties: {} },
      theirsProperties: { tags: [], customProperties: { owner: "Ada" } },
    });
    expect(dialog.host.textContent).toContain("Ada");
    await dialog.click("保留我的修改");
    expect(dialog.updateNote).toHaveBeenCalledWith("n1", expect.objectContaining({
      customProperties: {}, expectedVersion: 5,
    }));
  });

  // REQ-051
  it("forwards the chosen side after updating the existing local note", async () => {
    const dialog = await mount();

    await dialog.click("保留我的修改");

    expect(dialog.onResolve).toHaveBeenCalledWith("n1", "keepMine");
  });

  // REQ-051
  it("resolves a missing original as a remote deletion without creating a copy", async () => {
    const dialog = await mount();
    dialog.getNote.mockRejectedValueOnce(notFound);

    await dialog.click("保留我的修改");

    expect(dialog.host.querySelector('[role="status"]')?.textContent).toContain("原笔记");
    expect(dialog.updateNote).not.toHaveBeenCalled();
    expect(dialog.onResolve).not.toHaveBeenCalled();

    expect(dialog.button("将本机版本保存为副本")).toBeUndefined();
    expect(dialog.button("将远端版本保存为副本")).toBeUndefined();
    await dialog.click("删除远端版本");

    expect(dialog.onResolve).toHaveBeenCalledWith("n1", "deleteRemote");
  });

  // REQ-051
  it("can close a conflict without a write when the note disappears before the update", async () => {
    const dialog = await mount();
    dialog.updateNote.mockRejectedValueOnce(notFound);

    await dialog.click("采用远端版本");

    expect(dialog.updateNote).toHaveBeenCalledWith("n1", {
      expectedVersion: 5,
      title: "远端标题",
      type: "text",
      content: para("远端正文"),
    });
    expect(dialog.onResolve).not.toHaveBeenCalled();
    await dialog.click("删除远端版本");
    expect(dialog.onResolve).toHaveBeenCalledWith("n1", "deleteRemote");
  });

  // REQ-051
  it("does not offer copy actions when the original local note is gone", async () => {
    const dialog = await mount({
      mineContent: null,
      theirsContent: "echo remote",
      theirsProperties: { tags: ["test"], codeLanguage: "bash" },
    });
    dialog.getNote.mockRejectedValueOnce(notFound);

    await dialog.click("采用远端版本");

    expect(dialog.onResolve).not.toHaveBeenCalled();
    expect(dialog.button("将远端版本保存为副本")).toBeUndefined();
    expect(dialog.button("保留我的修改")).toBeUndefined();
    expect(dialog.button("删除远端版本")).toBeDefined();
  });

  // REQ-051
  it("allows closing a record without writing an empty snapshot", async () => {
    const dialog = await mount({ mineContent: null, theirsContent: null });

    expect(dialog.button("保留我的修改")?.disabled).toBe(true);
    expect(dialog.button("采用远端版本")?.disabled).toBe(true);
    await dialog.click("移除冲突记录");
    expect(dialog.getNote).toHaveBeenCalledWith("n1");
    expect(dialog.updateNote).not.toHaveBeenCalled();
    expect(dialog.onResolve).toHaveBeenCalledWith("n1");
  });

  // REQ-051、REQ-117
  it("resolves all eligible conflicts in batch and reports skipped items", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    root = createRoot(host);
    const getNote = vi.fn().mockImplementation(async (id: string) => {
      if (id === "n2") throw notFound;
      return { version: 5 };
    });
    const updateNote = vi.fn().mockResolvedValue({});
    const onResolve = vi.fn();
    await act(async () => {
      root!.render(
        <SyncConflictsDialog
          conflicts={[
            conflict({ noteId: "n1", title: "笔记1", theirsTitle: "远端1", theirsContent: para("远端1") }),
            conflict({ noteId: "n2", title: "笔记2", theirsTitle: "远端2", theirsContent: para("远端2") }),
            conflict({ noteId: "n3", title: "笔记3", theirsTitle: "远端3", theirsContent: para("远端3") }),
          ]}
          client={{ getNote, updateNote }}
          remoteClient={{ getNote: vi.fn() }}
          locale="zh-CN"
          onResolve={onResolve}
          onClose={vi.fn()}
        />,
      );
    });
    const btn = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "全部保留我的修改",
    );
    expect(btn).toBeDefined();
    await act(async () => btn!.click());

    expect(onResolve).toHaveBeenCalledTimes(2);
    expect(onResolve).toHaveBeenCalledWith("n1", "keepMine");
    expect(onResolve).toHaveBeenCalledWith("n3", "keepMine");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("已处理 2 项，1 项未处理");
  });

  // REQ-051、REQ-117
  it("resolves only selected conflicts when checkboxes are checked", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    root = createRoot(host);
    const getNote = vi.fn().mockResolvedValue({ version: 5 });
    const updateNote = vi.fn().mockResolvedValue({});
    const onResolve = vi.fn();
    await act(async () => {
      root!.render(
        <SyncConflictsDialog
          conflicts={[
            conflict({ noteId: "n1", title: "笔记1", theirsTitle: "远端1", theirsContent: para("远端1") }),
            conflict({ noteId: "n2", title: "笔记2", theirsTitle: "远端2", theirsContent: para("远端2") }),
          ]}
          client={{ getNote, updateNote }}
          remoteClient={{ getNote: vi.fn() }}
          locale="zh-CN"
          onResolve={onResolve}
          onClose={vi.fn()}
        />,
      );
    });
    const checkbox = host.querySelector('input[aria-label="笔记2"]') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    await act(async () => checkbox.click());

    const btn = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "采用远端 (1)",
    );
    expect(btn).toBeDefined();
    await act(async () => btn!.click());

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith("n2", "takeTheirs");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  // REQ-051
  it("supports split diff mode toggle and collapses extra cards when more than two conflicts exist", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SyncConflictsDialog
          conflicts={[
            conflict({ noteId: "n1", title: "笔记1", theirsTitle: "远端1", theirsContent: para("远端1") }),
            conflict({ noteId: "n2", title: "笔记2", direction: "download", theirsTitle: "远端2", theirsContent: para("远端2") }),
            conflict({ noteId: "n3", title: "笔记3", theirsTitle: "远端3", theirsContent: para("远端3") }),
          ]}
          client={{ getNote: vi.fn().mockResolvedValue({ version: 1 }), updateNote: vi.fn() }}
          remoteClient={{ getNote: vi.fn() }}
          locale="zh-CN"
          onResolve={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    // Only the first card is expanded initially when > 2 conflicts exist.
    expect(host.querySelectorAll(".sync-conflict-card.expanded")).toHaveLength(1);
    expect(host.querySelectorAll(".sync-conflict-card.collapsed")).toHaveLength(2);
    expect(host.textContent).toContain("本地上传冲突");
    expect(host.textContent).toContain("远端覆盖提示");

    expect(
      [
        ...host.querySelectorAll<HTMLButtonElement>(
          ".sync-conflict-card.collapsed .conflict-keepmine-btn",
        ),
      ].map((button) => button.disabled),
    ).toEqual([false, false]);
    expect(host.querySelector(".sync-conflict-card.collapsed .revision-hunk")).toBeNull();
    // Expand all cards
    const expandAllBtn = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "全部展开",
    );
    expect(expandAllBtn).toBeDefined();
    await act(async () => expandAllBtn!.click());
    expect(host.querySelectorAll(".sync-conflict-card.expanded")).toHaveLength(3);

    // Toggle to split view
    const modeBtn = host.querySelector(".revision-mode-btn") as HTMLButtonElement;
    expect(modeBtn).toBeTruthy();
    await act(async () => modeBtn.click());
    expect(host.querySelector(".sync-conflicts-dialog.split")).not.toBeNull();
    expect(host.querySelector(".revision-hunk.split")).not.toBeNull();
  });
});
