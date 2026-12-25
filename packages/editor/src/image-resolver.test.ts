// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { loadDocumentImages, observeEditorImages } from "./image-resolver.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// REQ-116
it("bounds attachment downloads and drops queued work when images leave the document", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const host = document.createElement("div");
  const elements = ["a", "a", "b", "c", "d", "e", "f", "g"].map((src) => {
    const image = document.createElement("img");
    image.dataset.ygdriaSource = src;
    host.append(image);
    return image;
  });
  const finish = new Map<string, (url: string) => void>();
  const resolve = vi.fn((src: string) => new Promise<string>((done) => finish.set(src, done)));
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const stop = observeEditorImages(host, resolve, undefined, true);
  expect([...finish.keys()]).toEqual(["a", "b", "c", "d"]);
  elements[5].remove();
  await new Promise((done) => setTimeout(done, 0));
  finish.get("a")!("blob:a");
  await vi.waitFor(() => expect(finish.has("f")).toBe(true));
  expect(elements[0].src).toBe(elements[1].src);
  expect(finish.has("e")).toBe(false);
  stop();
  finish.get("b")!("blob:b");
  await new Promise((done) => setTimeout(done, 0));
  expect(finish.has("g")).toBe(false);
  expect(revoke.mock.calls).toEqual([["blob:a"], ["blob:b"]]);
});

// REQ-080
it("shares static document loads and discards results after a file switch", async () => {
  const images = ["same", "same", "missing", "late"].map((link) => ({
    link,
    element: document.createElement("img"),
  }));
  let finish!: (url: string) => void;
  const resolve = vi.fn(async (src: string) => {
    if (src === "missing") throw new Error("Missing");
    if (src === "late")
      return new Promise<string>((done) => {
        finish = done;
      });
    return "data:image/png;base64,AA==";
  });
  const error = vi.fn();
  const dispose = loadDocumentImages(images, resolve, error);
  await vi.waitFor(() =>
    expect(error).toHaveBeenCalledExactlyOnceWith(images[2].element, "missing"),
  );
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(images[0].element.src).toEqual(images[1].element.src);
  expect(images[0].element.src).toMatch(/^data:image/);
  dispose();
  finish("data:image/png;base64,BA==");
  await new Promise((done) => setTimeout(done, 0));
  expect(images[3].element.getAttribute("src")).toBeNull();
});

// REQ-048
it("leaves Mermaid images under the diagram component's ownership", () => {
  const host = document.createElement("div");
  host.innerHTML = '<figure class="diagram"><img src="blob:chart"></figure>';
  const resolve = vi.fn(async (url: string) => url);
  const stop = observeEditorImages(host, resolve);
  stop();
  expect(resolve).not.toHaveBeenCalled();
});

// 工程检查 图片请求复用
it("shares an image request and ignores unrelated edits or moves", async () => {
  const host = document.createElement("div");
  host.innerHTML = '<p><img data-ygdria-source="a"></p><img data-ygdria-source="a">';
  const resolve = vi.fn(async (src: string) => "blob:" + src);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const stop = observeEditorImages(host, resolve);
  try {
    const [a, b] = host.querySelectorAll("img");
    await vi.waitFor(() => expect([a.src, b.src]).toEqual(["blob:a", "blob:a"]));
    host.append(a);
    host.querySelector("p")!.append("typing");
    b.remove();
    const c = document.createElement("img");
    c.dataset.ygdriaSource = "c";
    host.append(c);
    await vi.waitFor(() => expect(c.src).toBe("blob:c"));
    expect(resolve.mock.calls).toEqual([["a"], ["c"]]);
    expect(revoke).not.toHaveBeenCalled();
    a.remove();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:a"));
  } finally {
    stop();
  }
  expect(revoke.mock.calls).toEqual([["blob:a"], ["blob:c"]]);
});

// 工程检查 图片地址释放
it("revokes a late URL after a source replacement or editor teardown", async () => {
  const host = document.createElement("div");
  host.innerHTML = '<img data-ygdria-source="a">';
  const callbacks = new Map<string, (url: string) => void>();
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const stop = observeEditorImages(
    host,
    (src) => new Promise((resolve) => callbacks.set(src, resolve)),
  );
  const image = host.querySelector("img")!;
  image.dataset.ygdriaSource = "b";
  await vi.waitFor(() => expect(callbacks.has("b")).toBe(true));
  callbacks.get("a")!("blob:old");
  await Promise.resolve();
  expect(image.getAttribute("src")).toBeNull();
  stop();
  callbacks.get("b")!("blob:late");
  await Promise.resolve();
  expect(revoke.mock.calls).toEqual([["blob:old"], ["blob:late"]]);
});
