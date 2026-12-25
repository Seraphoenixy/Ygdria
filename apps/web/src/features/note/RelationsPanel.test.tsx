// @vitest-environment happy-dom
import type { NoteRelations } from "@ygdria/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RelationsPanel } from "./RelationsPanel";

// REQ-015
it("shows only outgoing links and individual backlink occurrences", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const data: NoteRelations = {
    outgoingLinks: [{ noteId: "target", title: "Target", isProtected: false }],
    backlinks: ["First ", "Second "].map((before, occurrence) => ({
      noteId: "source",
      title: "Source",
      isProtected: false,
      before,
      occurrence,
      label: "Alias",
      after: " here",
    })),
  };
  const openNote = vi.fn();
  const openBacklink = vi.fn();
  try {
    await act(async () =>
      root.render(
        <RelationsPanel
          relations={{ data, isLoading: false, isError: false }}
          locale="en"
          openNote={openNote}
          openBacklink={openBacklink}
        />,
      ),
    );
    const groups = host.querySelectorAll(".relations-group");
    expect(groups).toHaveLength(2);
    expect(host.querySelectorAll("button")).toHaveLength(3);
    const contexts = groups[1].querySelectorAll<HTMLElement>(".relation-context");
    expect(contexts).toHaveLength(2);
    expect(contexts[1].textContent).toBe("Second Alias here");
    expect(contexts[1].querySelector("mark")?.textContent).toBe("Alias");
    contexts[1].click();
    expect(openBacklink).toHaveBeenCalledExactlyOnceWith("source", 1);
    groups[0].querySelector("button")!.click();
    expect(openNote.mock.calls).toEqual([["target"]]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
