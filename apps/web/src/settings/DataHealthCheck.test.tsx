// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { YgdriaClient } from "@ygdria/api-client";
import { SettingsPage } from "./SettingsPage";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const report = {
  notes: 12,
  protectedNotes: 1,
  revisions: 7,
  indexedNotes: 9,
  placements: 13,
  attachments: 5,
  issues: [{ kind: "attachment-file-missing", count: 2 }],
};
const task = {
  id: "test",
  kind: "health-check",
  status: "succeeded",
  completedAt: Date.now(),
  result: { health: report },
};
let root: ReturnType<typeof createRoot>;
let cache: QueryClient;
afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear();
  document.body.replaceChildren();
  localStorage.clear();
});

async function mount(maintenanceStatus: ReturnType<typeof vi.fn>, mobile = false, policy?: Promise<{revisionLimit:number; trashRetentionMs:number}>) {
  const startHealthCheck = vi.fn().mockResolvedValue({ id: task.id });
  const client = {
    getServerUrl: () => mobile ? "https://site.example" : "",
    createPairingToken: async () => ({ pairingToken: "once", expiresAt: Date.now() + 300_000 }),
    retentionPolicy: async () => policy ?? ({
      revisionLimit: 3,
      trashRetentionMs: 0,
    }),
    maintenanceStatus,
    startHealthCheck,
  } as unknown as YgdriaClient;
  cache = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <SettingsPage
          locale="en"
          onLocaleChange={vi.fn()}
          purgingTrash={false}
          onPurgeTrash={vi.fn()}
          platform={mobile ? "mobile" : "web"}
          client={client}
        />
      </QueryClientProvider>,
    ),
  );
  await settle();
  const section = document.querySelector<HTMLElement>("#settings-health")!;
  return { section, button: section.querySelector("button")!, startHealthCheck };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

// REQ-160
it("移动端设置拒绝 HTTP，原站点仍可签发配对令牌", async () => {
  localStorage.setItem("ygdria.settings", JSON.stringify({ syncServerUrl: "https://site.example" }));
  await mount(vi.fn().mockResolvedValue({ task: null }), true);
  expect(document.querySelector("#settings-transfer")).toBeNull();
  expect(document.querySelector("#settings-etapi")).toBeNull();
  const url = document.querySelector<HTMLInputElement>("#settings-sync input[type=url]")!;
  await act(async () => {
    url.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(url, "http://example.org");
    url.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => url.blur());
  expect(document.querySelector("#settings-sync [role=alert]")?.textContent).toContain("HTTPS");
  expect(JSON.parse(localStorage.getItem("ygdria.settings")!).syncServerUrl).toBe("https://site.example");
  const issue = Array.from(document.querySelectorAll("#settings-sync button"))
    .find((button) => button.textContent === "Generate pairing token") as HTMLButtonElement;
  await act(async () => issue.click());
  expect(document.querySelector(".pairing-token")?.textContent).toBe("once");
});

// REQ-115
it("附件设置只保留每日清理说明和立即清理入口", async () => {
  await mount(vi.fn().mockResolvedValue({ task: null }));
  const attachments = document.querySelector("#settings-attachments")!;
  expect(attachments.textContent).toContain("cleared daily");
  expect(attachments.querySelector("input,select")).toBeNull();
  expect(attachments.querySelector("button")?.textContent).toBe("Clear now");
  expect(document.querySelector("#settings-trash input")).toBeTruthy();
});

// REQ-120、REQ-161、REQ-166
it("only starts on demand and displays issue counts and protected exclusions", async () => {
  const status = vi.fn().mockResolvedValueOnce({ task: null }).mockResolvedValue({ task });
  const { startHealthCheck, section, button } = await mount(status);
  expect(startHealthCheck).not.toHaveBeenCalled();
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  await settle();
  expect(startHealthCheck).toHaveBeenCalledOnce();
  expect(section.querySelector("li")?.textContent).toContain("Missing attachment files2");
  expect(section.textContent).toContain("Protected note bodies skipped");
  expect(section.textContent).not.toContain("No issues found");
  expect(button.textContent).toBe("Check again");
});

// REQ-120
it("resumes a running check and prevents concurrent maintenance", async () => {
  const status = vi.fn().mockResolvedValue({ task: { ...task, status: "running", result: null } });
  const { section, button, startHealthCheck } = await mount(status);
  expect(button.disabled).toBe(true);
  expect(document.querySelectorAll("#settings-database button:disabled")).toHaveLength(2);
  status.mockResolvedValue({ task: { ...task, result: { health: { ...report, issues: [] } } } });
  await act(async () => {
    await cache.invalidateQueries();
  });
  await settle();
  expect(section.textContent).toContain("No issues found");
  expect(button.disabled).toBe(false);
  expect(startHealthCheck).not.toHaveBeenCalled();
});

// REQ-120、REQ-161、REQ-166
it("does not display success when the task fails or returns an incomplete report", async () => {
  const status = vi.fn().mockResolvedValue({ task: { ...task, result: {} } });
  const { section } = await mount(status);
  expect(section.querySelector('[role="alert"]')).toBeTruthy();
  expect(section.textContent).not.toContain("No issues found");
});

// REQ-120、REQ-161、REQ-166
it("does not attribute an unrelated task result to the requested check", async () => {
  const status = vi
    .fn()
    .mockResolvedValueOnce({ task: null })
    .mockResolvedValue({
      task: { ...task, id: "different", result: { health: { ...report, issues: [] } } },
    });
  const { section, button } = await mount(status);
  await act(async () => button.click());
  await settle();
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("no longer available");
  expect(section.textContent).not.toContain("No issues found");
});

// REQ-115、REQ-160、REQ-165
it("读到当前库策略后才允许编辑保留期限和修订上限", async () => {
  const policy = Promise.withResolvers<{revisionLimit:number; trashRetentionMs:number}>();
  await mount(vi.fn().mockResolvedValue({task:null}), false, policy.promise);
  const trash = document.querySelector<HTMLInputElement>("#settings-trash input")!;
  const unit = document.querySelector<HTMLSelectElement>("#settings-trash select")!;
  const limit = document.querySelectorAll<HTMLInputElement>("#settings-revisions input")[1];
  expect(trash.disabled && unit.disabled && limit.disabled).toBe(true);
  await act(async()=>policy.resolve({revisionLimit:8,trashRetentionMs:86400000}));
  expect(trash.disabled || unit.disabled || limit.disabled).toBe(false);
  expect(trash.value).toBe("1");
  expect(limit.value).toBe("8");
});
