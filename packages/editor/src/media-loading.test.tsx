// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { YgdriaEditor } from "./YgdriaEditor.js";

const draw = vi.hoisted(() => vi.fn());
vi.mock("mermaid", () => ({
  default: { registerLayoutLoaders: vi.fn(), initialize: vi.fn(), render: draw },
}));

// REQ-116
it("loads nearby diagrams and authenticated images without requesting offscreen media", async () => {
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
  const reveal = (...targets: Element[]) =>
    act(async () => notify(targets.map((target) => ({ target, isIntersecting: true }))));
  draw.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 40"/>' });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:diagram");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const resolve = vi.fn(async (src: string) => "blob:" + src.split("/").at(-1));
  const save = vi.fn();
  const content = {
    type: "doc",
    content: ["one", "one", "two", "three"].flatMap((id) => [
      { type: "image", attrs: { src: "/api/v1/attachments/" + id } },
      {
        type: "codeBlock",
        attrs: { language: "mermaid" },
        content: [{ type: "text", text: "flowchart TD\nA --> " + id }],
      },
    ]),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const view = (id: string) =>
    act(async () => {
      root.render(
        <YgdriaEditor
          key={id}
          documentId={id}
          content={content}
          readOnly
          resolveImageSrc={resolve}
          onSave={save}
        />,
      );
    });
  try {
    await view("first");
    const images = host.querySelectorAll("img[data-ygdria-source]");
    const diagrams = host.querySelectorAll("pre");
    expect(observed.size).toBe(8);
    expect(resolve).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
    await reveal(images[0], diagrams[0], images[1], diagrams[1]);
    await act(async () => {
      await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/attachments/one",
      expect.any(AbortSignal),
    );
    expect(images[0].getAttribute("src")).toBe("blob:one");
    expect(images[1].getAttribute("src")).toBe("blob:one");
    expect(images[2].hasAttribute("src")).toBe(false);
    expect(host.querySelectorAll(".diagram-preview img")).toHaveLength(2);
    expect(observed.size).toBe(4);
    await reveal(images[2]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(images[2].getAttribute("src")).toBe("blob:two");
    await view("remount");
    expect(revoke).toHaveBeenCalledWith("blob:one");
    expect(observed.size).toBe(8);
    await reveal(images[3], diagrams[3], host.querySelector("pre")!);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll(".diagram-preview img")).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  expect(observed.size).toBe(0);
});
