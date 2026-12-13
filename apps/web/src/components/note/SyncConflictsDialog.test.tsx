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

  it("keeps the upload legend and hides the no-difference hint when only the title changed", () => {
    const html = renderDialog([
      conflict({ title: "新标题", mineContent: para("同一段正文"), theirsTitle: "旧标题", theirsContent: para("同一段正文") }),
    ]);
    expect(html).toContain("远端保留的版本");
    expect(html).toContain("旧标题");
    expect(html).not.toContain("无差异");
  });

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
    const createNote = vi.fn().mockResolvedValue({});
    const getRemoteNote = vi.fn();
    const onResolve = vi.fn();
    await act(async () => {
      root!.render(
        <SyncConflictsDialog
          conflicts={[
            conflict({ theirsTitle: "远端标题", theirsContent: para("远端正文"), ...overrides }),
          ]}
          client={{ getNote, updateNote, createNote }}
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
    return { host, getNote, updateNote, createNote, onResolve, button, click };
  }

  const notFound = Object.assign(new Error("Not found"), { statusCode: 404 });

  it("requires an explicit copy after the original note read returns 404", async () => {
    const dialog = await mount();
    dialog.getNote.mockRejectedValueOnce(notFound);

    await dialog.click("保留我的修改");

    expect(dialog.host.querySelector('[role="status"]')?.textContent).toContain("原笔记");
    expect(dialog.updateNote).not.toHaveBeenCalled();
    expect(dialog.createNote).not.toHaveBeenCalled();
    expect(dialog.onResolve).not.toHaveBeenCalled();

    await dialog.click("将本机版本保存为副本");

    expect(dialog.createNote).toHaveBeenCalledWith({
      title: "标题",
      type: "text",
      content: para("本机正文"),
    });
    expect(dialog.onResolve).toHaveBeenCalledWith("n1");
  });

  it("can close a conflict without a write when the note disappears before the update", async () => {
    const dialog = await mount();
    dialog.updateNote.mockRejectedValueOnce(notFound);

    await dialog.click("采用远端版本");

    expect(dialog.updateNote).toHaveBeenCalledWith("n1", {
      expectedVersion: 5,
      type: "text",
      content: para("远端正文"),
    });
    expect(dialog.onResolve).not.toHaveBeenCalled();
    await dialog.click("移除冲突记录");
    expect(dialog.createNote).not.toHaveBeenCalled();
    expect(dialog.onResolve).toHaveBeenCalledWith("n1");
  });

  it("keeps the conflict when saving a remote copy fails and allows retry", async () => {
    const dialog = await mount({ mineContent: null, theirsContent: "echo remote" });
    dialog.getNote.mockRejectedValueOnce(notFound);
    dialog.createNote.mockRejectedValueOnce(new Error("Storage unavailable"));

    expect(dialog.button("保留我的修改")?.disabled).toBe(true);
    await dialog.click("采用远端版本");
    await dialog.click("将远端版本保存为副本");

    expect(dialog.host.querySelector('[role="alert"]')?.textContent).toContain("Storage unavailable");
    expect(dialog.onResolve).not.toHaveBeenCalled();
    await dialog.click("将远端版本保存为副本");
    expect(dialog.createNote).toHaveBeenLastCalledWith({
      title: "远端标题",
      type: "code",
      code: "echo remote",
    });
    expect(dialog.onResolve).toHaveBeenCalledWith("n1");
  });

  it("allows closing a record without writing an empty snapshot", async () => {
    const dialog = await mount({ mineContent: null, theirsContent: null });

    expect(dialog.button("保留我的修改")?.disabled).toBe(true);
    expect(dialog.button("采用远端版本")?.disabled).toBe(true);
    await dialog.click("移除冲突记录");
    expect(dialog.getNote).not.toHaveBeenCalled();
    expect(dialog.updateNote).not.toHaveBeenCalled();
    expect(dialog.createNote).not.toHaveBeenCalled();
    expect(dialog.onResolve).toHaveBeenCalledWith("n1");
  });
});
