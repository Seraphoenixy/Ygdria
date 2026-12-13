// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { YgdriaEditor } from "./YgdriaEditor.js";

it("loads the initial document once and still applies external refreshes and note switches", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const getJSON = vi.spyOn(Editor.prototype, "getJSON");
  const onSave = vi.fn();
  const render = (id: string, text: string, count: number, readOnly: boolean) =>
    act(async () => {
      const content = Array.from({ length: count }, () => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      }));
      root.render(
        <YgdriaEditor
          documentId={id}
          content={{ type: "doc", content }}
          readOnly={readOnly}
          onSave={onSave}
        />,
      );
    });
  try {
    await render("a", "first", 300, true);
    expect(getJSON).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".ygdria-deferred-layout .ygdria-editor > p")).toHaveLength(300);
    await render("a", "updated", 300, false);
    expect(host.querySelector(".ygdria-deferred-layout")).toBeNull();
    expect(host.querySelector("p")?.textContent).toBe("updated");
    await render("b", "next", 1, true);
    expect(host.querySelector(".ygdria-deferred-layout")).toBeNull();
    expect(host.querySelector(".ygdria-editor")?.textContent).toBe("next");
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    getJSON.mockRestore();
    vi.unstubAllGlobals();
  }
});
