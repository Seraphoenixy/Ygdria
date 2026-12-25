// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { statusBarColor } from "../platform/capacitor";
import { blocksWorkspaceGesture } from "../hooks/useMobileGestures";

// REQ-044
it("expands minified theme tokens for the Android status bar", () => {
  expect(statusBarColor(" #fff ")).toBe("#ffffff");
  expect(statusBarColor("#1234")).toBe("#11223344");
  expect(statusBarColor("#161b22")).toBe("#161b22");
});

// 工程检查 移动手势冲突处理
it("leaves form controls, editors, overlays and horizontal scrollers to their own gestures", () => {
  const host = document.createElement("div");
  host.innerHTML = `<input><div contenteditable="true"><b>edit</b></div>
    <dialog open><span>sheet</span></dialog><div style="overflow-x:auto"><table></table></div><p>read</p>`;
  document.body.append(host);
  try {
    const scroller = host.querySelector("table")!.parentElement!;
    Object.defineProperties(scroller, { scrollWidth: { value: 600 }, clientWidth: { value: 320 } });
    for (const selector of ["input", "b", "span", "table"]) {
      expect(blocksWorkspaceGesture(host.querySelector(selector))).toBe(true);
    }
    expect(blocksWorkspaceGesture(host.querySelector("p"))).toBe(false);
  } finally {
    host.remove();
  }
});
