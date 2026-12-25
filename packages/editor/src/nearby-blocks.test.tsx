// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { prepareDocumentForPrint } from "./nearby-blocks.js";
import { YgdriaEditor } from "./YgdriaEditor.js";

// REQ-061、REQ-141
it("activates nearby code, formulas and tables once without updating the document", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const observed = new Set<Element>();
  let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onSave = vi.fn();
  const content = {
    type: "doc",
    content: Array.from({ length: 8 }, () => [
      {
        type: "codeBlock",
        attrs: { language: "javascript" },
        content: [{ type: "text", text: "const value = 1;" }],
      },
      { type: "mathBlock", attrs: { formula: "x^2" } },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [{ type: "tableCell", content: [{ type: "paragraph" }] }],
          },
        ],
      },
    ]).flat(),
  };
  const render = (readOnly: boolean) =>
    act(async () => {
      root.render(<YgdriaEditor content={content} readOnly={readOnly} onSave={onSave} />);
    });
  try {
    await render(true);
    const first = (selector: string) => host.querySelector<HTMLElement>(selector)!;
    expect(host.querySelectorAll("pre")).toHaveLength(8);
    expect(first("pre").textContent).toContain("const value");
    expect(host.querySelector(".hljs-keyword, .katex, .ygdria-code-block-toolbar")).toBeNull();
    expect(first("col").style.width).toBe("");
    const targets = [first("pre"), first(".ygdria-math"), first(".tableWrapper")];
    expect(targets.every((target) => observed.has(target))).toBe(true);
    await act(async () => notify(targets.map((target) => ({ target, isIntersecting: true }))));
    expect(targets.some((target) => observed.has(target))).toBe(false);
    expect(host.querySelectorAll(".hljs-keyword")).toHaveLength(1);
    expect(host.querySelectorAll(".katex")).toHaveLength(1);
    expect(first("col").style.width).toMatch(/px$/);
    expect(host.querySelectorAll(".ygdria-code-block-toolbar")).toHaveLength(1);
    expect(first("select").hasAttribute("disabled")).toBe(true);
    await act(async () => prepareDocumentForPrint(host));
    expect(host.querySelectorAll(".katex")).toHaveLength(8);
    expect(host.querySelectorAll(".ygdria-code-block-toolbar")).toHaveLength(8);
    expect(
      Array.from(host.querySelectorAll("col")).every((col) => col.style.width.endsWith("px")),
    ).toBe(true);
    await render(false);
    expect(first("select").hasAttribute("disabled")).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
  expect(observed.size).toBe(0);
});
