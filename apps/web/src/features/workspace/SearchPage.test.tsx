// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SearchPage } from "./SearchPage";

// REQ-117
it("keeps tag searches, manual scope, resets and clone navigation inside the focused branch", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient();
  const client = new YgdriaClient();
  const open = vi.fn();
  const tags = vi.spyOn(client, "tagStats").mockResolvedValue([]);
  const calls: URLSearchParams[] = [];
  const tree = [
    ["a", "root", "Alpha"],
    ["b", "root", "Beta"],
    ["a1", "a", "Child"],
    ["b1", "b", "Outside"],
  ].map(([placementId, parentPlacementId, title]) => ({
    placementId,
    parentPlacementId,
    title,
    position: 0,
    noteId: placementId.length > 1 ? "clone" : placementId,
  }));
  const preset = { tag: "audit" };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string) => {
    const params = new URL(url).searchParams;
    calls.push(params);
    return Response.json({
      items: [
        {
          title: "Match",
          noteId: "clone",
          matchedPlacementIds: [params.get("placementId") === "b" ? "b1" : "a1"],
          snippet: "",
          updatedAt: "2026-01-01",
        },
      ],
      total: 1,
      hasMore: false,
    });
  });
  const render = async (focusedPlacementId: string) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <SearchPage
            client={client}
            locale="en"
            isActive
            tree={tree}
            preset={preset}
            focusedPlacementId={focusedPlacementId}
            onOpenNote={open}
          />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  const click = async (selector: string) =>
    act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const scope = () => host.querySelector<HTMLSelectElement>(".search-filters select")!;
  try {
    await render("a");
    expect([...scope().options].map((option) => option.value)).toEqual(["a", "a1"]);
    expect(calls.map((params) => params.get("placementId"))).toEqual(["a"]);
    expect(calls[0].get("tag")).toBe("audit");
    expect(tags).toHaveBeenLastCalledWith("a");
    await click(".search-result");
    expect(open).toHaveBeenCalledWith("clone", undefined, "a1");
    await act(async () => {
      scope().value = "a1";
      scope().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click('button[type="submit"]');
    expect(calls.at(-1)?.get("placementId")).toBe("a1");
    expect(tags).toHaveBeenLastCalledWith("a1");
    await click(".search-options button");
    expect(scope().value).toBe("a");
    await click('button[type="submit"]');
    expect(calls.at(-1)?.get("placementId")).toBe("a");
    await render("b");
    expect([...scope().options].map((option) => option.value)).toEqual(["b", "b1"]);
    expect(calls.at(-1)?.get("placementId")).toBe("b");
    expect(calls.every((params) => params.has("placementId"))).toBe(true);
    expect(calls.at(-1)?.get("offset")).toBe("0");
    await click(".search-result");
    expect(open).toHaveBeenLastCalledWith("clone", undefined, "b1");
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

// REQ-159、REQ-164
it("combines filters, appends the next page and opens the matching placement", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient();
  const open = vi.fn();
  const calls: URLSearchParams[] = [];
  const tree = [
    {
      placementId: "branch",
      noteId: "root",
      title: "Branch",
      parentPlacementId: "root",
      position: 0,
    },
  ];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams: params } = new URL(url);
    if (pathname === "/api/v1/tags") return Response.json([{ tag: "audit", count: 2 }]);
    calls.push(params);
    const offset = Number(params.get("offset"));
    return Response.json({
      items: [
        {
          noteId: "note-" + offset,
          title: "Entry " + offset,
          updatedAt: "2026-02-10T00:00:00Z",
          snippet: "<mark>SWE</mark>-134",
          matchedPlacementIds: ["placement-" + offset],
          tags: ["audit"],
        },
      ],
      total: 2,
      hasMore: offset === 0,
    });
  });
  const settle = async () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  const submit = () =>
    act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  const enter = (selector: string, value: string) => {
    const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(
      new Event(field.tagName === "INPUT" ? "input" : "change", { bubbles: true }),
    );
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <SearchPage
            client={new YgdriaClient()}
            locale="en"
            isActive
            tree={tree}
            preset={{ placementId: "branch" }}
            onOpenNote={open}
          />
        </QueryClientProvider>,
      ),
    );
    await settle();
    expect(calls[0].get("placementId")).toBe("branch");
    await act(async () => {
      enter(".search-page-input input", "SWE");
      enter("input[list]", "audit");
      enter(".search-filters label:nth-child(3) select", "code");
      enter(".search-filters label:nth-child(4) input", "2026-02-10");
      enter(".search-filters label:nth-child(5) input", "2026-02-09");
      host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    });
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await act(async () => enter(".search-filters label:nth-child(5) input", "2026-02-10"));
    await submit();
    await settle();
    expect(Object.fromEntries(calls.at(-1)!)).toMatchObject({
      q: "SWE",
      tag: "audit",
      placementId: "branch",
      type: "code",
      includeArchived: "true",
      updatedFrom: String(new Date(2026, 1, 10).getTime()),
      updatedBefore: String(new Date(2026, 1, 11).getTime()),
      offset: "0",
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".search-more")!.click());
    await settle();
    expect(calls.at(-1)!.get("offset")).toBe("1");
    expect(host.querySelectorAll(".search-result")).toHaveLength(2);
    expect(host.querySelector(".search-more")).toBeNull();
    await act(async () => host.querySelectorAll<HTMLButtonElement>(".search-result")[1].click());
    expect(open).toHaveBeenCalledWith("note-1", "<mark>SWE</mark>-134", "placement-1");
    await act(async () => enter(".search-summary select", "title"));
    await settle();
    expect(Object.fromEntries(calls.at(-1)!)).toMatchObject({ sort: "title", offset: "0" });
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
