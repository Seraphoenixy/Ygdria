// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MobileTabBar } from "./MobileTabBar";
import { TabBar } from "./TabBar";

// REQ-044
it("opens sheets without creating notes or closing the current page on navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const create = vi.fn(),
    settings = vi.fn(),
    search = vi.fn();
  const click = async (selector: string) =>
    act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    await act(async () =>
      root.render(
        <MobileTabBar
          locale="en"
          treeOpen={false}
          activeTabId="search"
          creating={false}
          onCreate={create}
          onSettings={settings}
          onSearch={search}
          onToggleTree={vi.fn()}
          onHistory={vi.fn()}
          onGraph={vi.fn()}
          onArchive={vi.fn()}
          onAttachments={vi.fn()}
          onToday={vi.fn()}
        />,
      ),
    );
    expect(host.querySelectorAll(".mobile-tab")).toHaveLength(5);
    await click('.mobile-tab[aria-current="page"]');
    expect(search).toHaveBeenCalledOnce();
    await click(".mobile-create");
    expect(document.querySelector("dialog[open]")).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    await click(".mobile-sheet-action:nth-child(2)");
    expect(create).toHaveBeenCalledWith("code");
    expect(document.querySelector("dialog")).toBeNull();
    await click(".mobile-tab:last-child");
    await click(".mobile-sheet-action:last-child");
    expect(settings).toHaveBeenCalledOnce();
    expect(document.querySelector("dialog")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-159
it("switches phone tabs and keeps pinned tabs open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClose = vi.fn(),
    onTogglePin = vi.fn(),
    onActivate = vi.fn();
  try {
    await act(async () =>
      root.render(
        <TabBar
          phone
          locale="en"
          activeTabId="settings"
          tabs={[
            { id: "settings", kind: "settings" },
            { id: "search", kind: "search" },
          ]}
          pinnedTabIds={new Set(["settings"])}
          noteTitleForTab={() => ""}
          onActivate={onActivate}
          onNewTab={vi.fn()}
          onClose={onClose}
          onTogglePin={onTogglePin}
          onReorder={vi.fn()}
          onContextMenu={vi.fn()}
        />,
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    const rows = document.querySelectorAll<HTMLElement>(".mobile-tab-row");
    expect(rows).toHaveLength(2);
    await act(async () => rows[0].querySelector<HTMLButtonElement>("button:last-child")!.click());
    expect(onClose).not.toHaveBeenCalled();
    expect(onTogglePin).toHaveBeenCalledWith("settings");
    await act(async () => rows[1].querySelector("button")!.click());
    expect(onActivate).toHaveBeenCalledWith({ kind: "search", id: "search" });
    expect(document.querySelector("dialog")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
