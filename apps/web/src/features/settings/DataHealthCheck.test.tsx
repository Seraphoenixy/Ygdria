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

async function mount(maintenanceStatus: ReturnType<typeof vi.fn>) {
  const startHealthCheck = vi.fn().mockResolvedValue({ id: task.id });
  const client = {
    getServerUrl: () => "",
    retentionPolicy: async () => ({
      revisionLimit: 3,
      attachmentRetentionMs: 0,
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

it("does not display success when the task fails or returns an incomplete report", async () => {
  const status = vi.fn().mockResolvedValue({ task: { ...task, result: {} } });
  const { section } = await mount(status);
  expect(section.querySelector('[role="alert"]')).toBeTruthy();
  expect(section.textContent).not.toContain("No issues found");
});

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
