import { describe, expect, it } from "vitest";
import {
  absenceAction,
  acceptNote,
  decideSave,
  placementOrder,
  projectionFor,
  receiveClock,
  removedAttachments,
  treeRules,
} from "./index.js";

describe("领域规则", () => {
  // REQ-002、REQ-059
  it("版本检查先于保护和类型转换，快照缺席按代次决定保留范围", () => {
    const current = { version: 2, type: "text", isProtected: true };
    expect(decideSave(current, { type: "code", expectedVersion: 1 })).toEqual({
      action: "conflict",
      version: 2,
    });
    expect(decideSave(current, { type: "code", expectedVersion: 2 })).toEqual({
      action: "unchanged",
    });
    expect(absenceAction(3, { pendingGeneration: 3 }, true)).toBe("keep");
    expect(absenceAction(4, { pendingGeneration: 3 }, false)).toBe("recover");
    expect(absenceAction(4, { pendingGeneration: null }, false)).toBe("remove");
  });
  // REQ-033
  it("保护状态和代码类型分别控制投影", () => {
    expect(projectionFor("text", true)).toEqual({ searchable: false, links: false });
    expect(projectionFor("code", false)).toEqual({ searchable: true, links: false });
    expect(projectionFor("text", false)).toEqual({ searchable: true, links: true });
    const id = "00000000-0000-4000-8000-000000000001";
    const doc = {
      type: "doc",
      content: [{ type: "image", attrs: { src: "/api/v1/attachments/" + id } }],
    };
    expect(removedAttachments(doc, doc)).toEqual([]);
    expect(removedAttachments(doc, {})).toEqual([id]);
  });
  // 工程检查 位置排序与时钟上限
  it("保留未参与排序的位置并限制超前时间", () => {
    expect(placementOrder(["a", "b", "c"], ["b", "b", "missing"])).toEqual(["b", "a", "c"]);
    const source = { createdAt: 3, updatedAt: 20 };
    expect(receiveClock(10, 2).capRecord(source)).toEqual({ createdAt: 3, updatedAt: 12 });
    expect(source.updatedAt).toBe(20);
    expect(acceptNote(10, 10, false)).toBe(false);
    expect(acceptNote(11, 10, true)).toBe(false);
    expect(acceptNote(11, 10, false)).toBe(true);
  });
  // REQ-006
  it("限制系统位置和回收站操作", () => {
    const rules = treeRules(["root"], ["fixed"], "trash");
    expect(() => rules.assertNotSystemNote("root")).toThrow();
    expect(() => rules.assertNotSystemPlacement("fixed")).toThrow();
    expect(() => rules.assertCanUseAsNormalParent("trash")).toThrow();
  });
});
