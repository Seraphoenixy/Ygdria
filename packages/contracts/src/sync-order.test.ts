import { describe, it, expect } from "vitest";
import { orderPlacements, orderSyncChanges } from "./sync-order.js";
const placement = (id: string, parentPlacementId: string | null) => ({
  entityType: "placement",
  entityId: id,
  changeKind: "updated",
  data: { id, parentPlacementId },
});
describe("materialized sync dependency order", () => {
  // REQ-038
  it("keeps stable passes when duplicate parents become ready in different rounds", () => {
    const changes = [
      placement("leaf", "branch"),
      placement("branch", "root"),
      placement("root", null),
      placement("branch", null),
      placement("sibling", "root"),
      placement("child", "branch"),
      placement("late", "leaf"),
    ];
    expect(orderSyncChanges(changes)).toEqual([2, 3, 4, 1, 5, 0, 6].map((i) => changes[i]));
  });
  // REQ-038
  it("retains unresolved baseline rows after all acyclic placements", () => {
    const rows = [
      { id: "a", parentPlacementId: "b" },
      { id: "safe", parentPlacementId: null },
      { id: "b", parentPlacementId: "a" },
    ];
    expect(orderPlacements(rows, (row) => row, true)).toEqual([rows[1], rows[0], rows[2]]);
  });
  // REQ-038
  it("orders notes, ancestors, descendants, and order snapshots without mutating inputs", () => {
    const changes = [
      placement("child", "parent"),
      { entityType: "placement-order", entityId: "parent" },
      placement("parent", "grandparent"),
      { entityType: "note", entityId: "note" },
      placement("grandparent", null),
    ];
    expect(orderSyncChanges(changes).map((c) => c.entityId)).toEqual([
      "note",
      "grandparent",
      "parent",
      "child",
      "parent",
    ]);
    expect(changes[0].entityId).toBe("child");
  });
  // REQ-038
  it("retains duplicates and permits parents that already exist outside this batch", () => {
    const p = placement("parent", "existing");
    expect(orderSyncChanges([placement("child", "parent"), p, p]).map((c) => c.entityId)).toEqual([
      "parent",
      "parent",
      "child",
    ]);
    expect(orderSyncChanges([1, 2, 3])).toEqual([1, 2, 3]);
  });
  // REQ-038、REQ-111
  it("reports cycles before partial application, while malformed ids can be validated by the receiver", () => {
    expect(() => orderSyncChanges([placement("a", "b"), placement("b", "a")])).toThrow(/cycle/);
    expect(
      orderSyncChanges([
        { entityType: "placement", data: {} },
        { entityType: "placement", changeKind: "deleted", entityId: "old", data: null },
      ]),
    ).toHaveLength(2);
  });
});
