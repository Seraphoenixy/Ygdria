import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  index: 0,
  version: 1 as number | undefined,
  options: null as any,
  invalidate: vi.fn(),
}));
vi.mock("react", () => ({
  useRef: (initial: unknown) => {
    const index = state.index++;
    return (state.refs[index] ??= { current: initial });
  },
  useEffect: (effect: () => void) => effect(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return { data: state.version === undefined ? undefined : { version: state.version } };
  },
  useQueryClient: () => ({ invalidateQueries: state.invalidate }),
}));
import { useWorkspaceChanges, consumePublished } from "./useWorkspaceChanges";
const client = {
  getServerUrl: () => "local",
  workspaceVersion: async () => ({ version: state.version! }),
} as any;
function render(version: number | undefined, editing = false, enabled = true, loaded?: number) {
  state.index = 0;
  state.version = version;
  useWorkspaceChanges(client, enabled, editing, {
    current: loaded === undefined ? undefined : { client, version: loaded },
  });
}
function keys() {
  return state.invalidate.mock.calls.map(([input]) => input.queryKey[0]);
}
beforeEach(() => {
  state.refs = [];
  state.index = 0;
  state.invalidate.mockClear();
});
describe("external workspace change observation", () => {
  // REQ-054
  it("only skips the tree refresh for the exact version already loaded", () => {
    render(5, false, true, 5);
    expect(keys()).not.toContain("tree");
    expect(keys()).toContain("note");
    state.invalidate.mockClear();
    render(6, false, true, 5);
    expect(keys()).toContain("tree");
  });
  // REQ-054
  it("refreshes warm caches on first observation and later external changes without remote sync", () => {
    render(1);
    expect(keys()).toContain("tree");
    expect(keys()).toContain("note");
    state.invalidate.mockClear();
    render(1);
    expect(keys()).toEqual([]);
    render(2);
    expect(keys()).toContain("relations");
    expect(keys()).toContain("attachments");
    expect(keys()).toContain("tree");
    expect(keys()).toContain("note");
    expect(state.options.refetchInterval).toBe(2000);
    expect(state.options.refetchIntervalInBackground).toBe(false);
  });
  // REQ-054
  it("refreshes structure but defers the current note until the draft is saved", () => {
    render(1);
    state.invalidate.mockClear();
    render(2, true);
    expect(keys()).toContain("tree");
    expect(keys()).not.toContain("note");
    state.invalidate.mockClear();
    render(2, false);
    expect(keys()).toEqual(["note"]);
  });
  // REQ-054
  it("does not poll or invalidate without access and refreshes when access returns", () => {
    render(undefined, false, false);
    expect(state.options.enabled).toBe(false);
    expect(keys()).toEqual([]);
    render(3);
    expect(keys()).toContain("tree");
  });
});

// REQ-054
it("仅合并已发布的连续保存，外部写入或版本回退均触发刷新", () => {
  expect(
    consumePublished(
      new Map([
        [8, 10],
        [4, 8],
      ]),
      4,
      10,
    ),
  ).toBe(true);
  expect(consumePublished(new Map([[5, 8]]), 4, 8)).toBe(false);
  expect(consumePublished(new Map([[4, 8]]), 4, 9)).toBe(false);
  expect(consumePublished(new Map([[4, 8]]), 8, 4)).toBe(false);
});
