// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EditorToolbar } from "./EditorToolbar.js";

// REQ-117
it("retains the toolbar row without interactive controls in view mode", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (editing: boolean) =>
    act(() => {
      root.render(<EditorToolbar locale="en" editing={editing} onImportMarkdown={vi.fn()} />);
    });
  try {
    render(false);
    const row = host.querySelector(".editor-toolbar");
    expect(row?.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector("button")).toBeNull();
    render(true);
    expect(host.querySelector(".editor-toolbar")).toBe(row);
    expect(row?.getAttribute("aria-hidden")).toBe("false");
    expect(host.querySelector("button")).not.toBeNull();
    render(false);
    expect(host.querySelector(".editor-toolbar")).toBe(row);
    expect(host.querySelector("button")).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
