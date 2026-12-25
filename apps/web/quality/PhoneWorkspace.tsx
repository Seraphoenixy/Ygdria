import { YgdriaClient } from "@ygdria/api-client";
import { DEFAULT_PROTECTED_SESSION_TIMEOUT_MS } from "@ygdria/client-core/protection/client-crypto";
import { markdownToTiptap } from "@ygdria/editor";
import { SYSTEM_ROOT_NOTE_ID, SYSTEM_ROOT_PLACEMENT_ID } from "@ygdria/contracts";
import { App } from "../src/app/App";

/** Offline fixture for the phone workspace. No server or user credentials are used. */
const titles = [
  "根节点",
  "软件开发过程审计与验证记录",
  "项目计划",
  "会议记录",
  "阅读清单",
  "技术参考",
  "设计说明",
];
const tree = titles.map((title, index) => ({
  title,
  position: index,
  type: "text",
  isSystem: index === 0,
  placementId: index ? "position-" + index : SYSTEM_ROOT_PLACEMENT_ID,
  noteId: index ? "note-" + index : SYSTEM_ROOT_NOTE_ID,
  parentPlacementId: index === 0 ? null : index === 6 ? "position-2" : SYSTEM_ROOT_PLACEMENT_ID,
}));
const content = markdownToTiptap(
  [
    "## 过程审计",
    "本次检查覆盖软件需求、设计和验证记录。每项记录包含要求编号、检查结论及对应证据。",
    "## 审计记录",
    [
      "| 编号 | 检查项目 | 审计记录 |",
      "| --- | --- | --- |",
      ...Array.from(
        { length: 16 },
        (_, n) => `| SWE-${120 + n} | 核对软件安全需求和设计说明 | 记录验证过程及相关证据 |`,
      ),
    ].join("\n"),
  ].join("\n\n"),
).document;
const note = (id: string) => ({
  id,
  title: tree.find((item) => item.noteId === id)?.title,
  content,
  version: 1,
  type: "text",
  createdAt: "2026-06-01T10:00:00Z",
  updatedAt: "2026-06-01T10:00:00Z",
  tags: ["审计"],
});
const client = Object.assign(new YgdriaClient("https://fixture.invalid"), {
  health: async () => ({ status: "ok", requiresDeviceAuth: false }),
  tree: async () => tree,
  workspaceVersion: async () => ({ version: 1 }),
  getNote: async (id: string) => note(id),
  updateNote: async (id: string, update: { expectedVersion: number }) => ({
    ...note(id),
    ...update,
    version: update.expectedVersion + 1,
  }),
  listRelations: async () => ({ outgoingLinks: [], backlinks: [] }),
  protectedSession: async (): ReturnType<YgdriaClient["protectedSession"]> => ({
    configured: false,
    salt: null,
    verifier: null,
    timeoutMs: DEFAULT_PROTECTED_SESSION_TIMEOUT_MS,
  }),
  tagStats: async () =>
    ["软件工程", "审计", "项目管理", "过程资产", "文档"].map((tag, i) => ({
      tag,
      count: 30 - i * 4,
    })),
  searchPage: async () => ({
    items: [{ ...note("note-1"), noteId: "note-1", snippet: "核对软件安全需求和设计说明" }],
    total: 1,
    hasMore: false,
  }),
});

export function PhoneWorkspace() {
  return <App client={client} hasCachedStartupAuth />;
}
