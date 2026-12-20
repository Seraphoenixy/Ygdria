// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { observeEditorImages } from "./image-resolver.js";

afterEach(() => vi.restoreAllMocks());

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
