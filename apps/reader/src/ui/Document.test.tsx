// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CodeBlockProvider } from "@ygdria/editor/code-block-host";
import { Document } from "./Document";
import { YgdriaEditor, markdownToTiptap } from "@ygdria/editor";
import { locale } from "./i18n";
import { documentLanguage } from "./language";
import { findDocumentRanges } from "@ygdria/editor/reading";

// REQ-061
it("reuses diagrams across file switches and redraws changed source", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const measure = vi.fn(() => ({ x: 0, y: 0, width: 60, height: 18 }));
  Object.assign(SVGElement.prototype, { getBBox: measure, getComputedTextLength: () => 60 });
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `:root { --font-sans: sans-serif; --color-surface: white;
    --color-surface-2: white; --color-fg: black; --color-fg-muted: gray;
    --color-border: silver; --color-border-strong: gray; --graph-line: gray; }`;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
    },
  );
  const render = (file: string, source: string) =>
    act(async () =>
      root.render(
        <CodeBlockProvider imageMode="data" diagramMode="reader">
          <Document
            key={file}
            location={{ root: "project", file }}
            source={source}
            startAtTop
            onLink={vi.fn()}
          />
        </CodeBlockProvider>,
      ),
    );
  const source = ["```mermaid", "flowchart TD", "A[read] --> B", "```"].join("\n");
  const preview = () =>
    decodeURIComponent(host.querySelector(".diagram-preview img")?.getAttribute("src") ?? "");
  const waitForPreview = async (text: string) =>
    vi.waitFor(
      async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
        expect(preview()).toContain(text);
      },
      { timeout: 3000 },
    );
  try {
    await render("a.md", "# First\n\n" + source);
    await waitForPreview("read");
    const first = preview();
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    await render("b.md", "# Other");
    await render("a.md", "# Updated\n\n" + source);
    expect(preview()).toBe(first);
    expect(measure).not.toHaveBeenCalled();
    await render("a.md", "# Updated\n\n" + source.replace("read", "write"));
    await waitForPreview("write");
    expect(measure).toHaveBeenCalled();
  } finally {
    style.remove();
    Reflect.deleteProperty(SVGElement.prototype, "getBBox");
    Reflect.deleteProperty(SVGElement.prototype, "getComputedTextLength");
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-061
it("keeps later diagrams deferred when restoring a reading position or opening long prose", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const diagram = ["```mermaid", "flowchart TD", "A --> B", "```"].join("\n");
  try {
    for (const [file, prefix, startAtTop] of [
      ["restore.md", "# Section", false],
      ["long.md", "text".repeat(300), true],
    ] as const) {
      await act(async () =>
        root.render(
          <Document
            key={file}
            location={{ root: "project", file }}
            source={prefix + "\n\n" + diagram}
            startAtTop={startAtTop}
            onLink={vi.fn()}
          />,
        ),
      );
      expect(host.querySelector(".diagram")).toBeNull();
      expect(host.querySelector("pre")?.textContent).toContain("A --> B");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-212
it.each([
  ["readme.MARKDOWN", "markdown"],
  ["src/index.TSX", "typescript"],
  ["lib/main.py", "python"],
  ["src/main.rs", "rust"],
  ["test.mjs", "javascript"],
  ["app.yml", "yaml"],
  ["api.json", "json"],
  ["Dockerfile", "dockerfile"],
  ["build/CMakeLists.txt", "cmake"],
  ["Makefile", "makefile"],
  ["LICENSE", "plaintext"],
  ["data.unknown", "plaintext"],
])("recognizes the code note language of %s", (file, language) => {
  expect(documentLanguage(file)).toBe(language);
});

// REQ-212
it("displays literal source and copies original whitespace without loading embedded content", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const copy = vi.fn().mockResolvedValue(undefined);
  const image = vi.fn();
  vi.stubGlobal("reader", { image });
  const source = '# Heading\r\n\t<img src="remote.png">\r\n<script>alert(1)</script>\r\n';
  const render = (file: string, text: string) =>
    act(async () =>
      root.render(
        <CodeBlockProvider writeText={copy}>
          <Document location={{ root: "project", file }} source={text} onLink={vi.fn()} />
        </CodeBlockProvider>,
      ),
    );
  try {
    await render("page.html", source);
    expect(host.querySelector(".code-note-document pre")?.textContent).toBe(source);
    expect(host.querySelector("img, script, h1, [contenteditable=true]")).toBeNull();
    expect(image).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(4);
    expect(findDocumentRanges(host, '<img src="remote.png">')).toHaveLength(1);
    await act(async () => host.querySelector<HTMLButtonElement>(".reader-copy")!.click());
    expect(copy).toHaveBeenCalledExactlyOnceWith(source);
    const large = "row\n".repeat(10000);
    await render("data.unknown", large);
    expect(host.querySelector('[data-language="plaintext"] pre')?.textContent).toBe(large);
    expect(host.querySelectorAll(".is-fixed-lines .ygdria-code-block-gutter span")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-138
it("navigates formatted footnotes locally and keeps their document links active", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onLink = vi.fn();
  const location = { root: "project", file: "notes.md" };
  const source = "Text[^abc].\n\n[^abc]: **See** $x$ and [more](other.md).";
  try {
    await act(async () =>
      root.render(<Document location={location} source={source} onLink={onLink} />),
    );
    const ref = host.querySelector<HTMLElement>(".ygdria-footnote-ref")!;
    const def = host.querySelector<HTMLElement>(".ygdria-footnote-def")!;
    expect(def.querySelector(".ygdria-footnote-label")?.textContent).toBe("abc.");
    expect(def.querySelector("strong")?.textContent).toBe("See");
    expect(def.querySelector(".katex")).not.toBeNull();
    ref.scrollIntoView = vi.fn();
    def.scrollIntoView = vi.fn();
    ref.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(def.scrollIntoView).toHaveBeenCalledOnce();
    def.querySelector("button")!.click();
    expect(ref.scrollIntoView).toHaveBeenCalledOnce();
    expect(onLink).not.toHaveBeenCalled();
    def.querySelector("a")!.click();
    expect(onLink).toHaveBeenCalledExactlyOnceWith("other.md");
    await act(async () =>
      root.render(<Document location={location} source="Next" onLink={onLink} />),
    );
    expect(host.textContent?.trim()).toBe("Next");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-139
it("masks exported redactions and hides them again on an outside press", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const source = '<span data-ygdria-redacted class="is-revealed"><strong>hidden</strong></span>';
  try {
    await act(async () =>
      root.render(
        <Document
          location={{ root: "project", file: "note.md" }}
          source={source}
          onLink={vi.fn()}
        />,
      ),
    );
    const mask = host.querySelector<HTMLElement>(".ygdria-redacted")!;
    expect(mask.classList.contains("is-revealed")).toBe(false);
    mask.click();
    expect(mask.classList.contains("is-revealed")).toBe(true);
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(mask.classList.contains("is-revealed")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-137
it("sizes Markdown tables from both header and body and remeasures changed layouts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const location = { root: "project", file: "table.md" };
  const source = "| Long heading | B |\n|---|---|\n| A | " + "value ".repeat(20) + "|";
  const render = (text = source) =>
    act(async () => {
      root.render(<Document location={location} source={text} onLink={vi.fn()} />);
    });
  const layout = () =>
    act(async () => {
      await new Promise(requestAnimationFrame);
    });
  const widths = () =>
    Array.from(host.querySelectorAll("col"), (col) => parseFloat(col.style.width));
  try {
    await render();
    await layout();
    const table = host.querySelector("table")!;
    const [first, second] = widths();
    disconnect.mockClear();
    expect(first).toBeGreaterThan(64);
    expect(second).toBeGreaterThan(first);
    // jsdom does not resolve the Reader's inherited font shorthand on table cells.
    table.rows[1].cells[1].querySelector("p")!.style.fontSize = "24px";
    table.parentElement!.style.fontSize = "24px";
    resize();
    await layout();
    expect(host.querySelector("table")).toBe(table);
    expect(widths()).toHaveLength(2);
    expect(widths()[1]).toBeGreaterThan(second);
    expect(disconnect).not.toHaveBeenCalled();
    Object.defineProperty(table.parentElement!, "clientWidth", { value: 160 });
    resize();
    await layout();
    expect(widths().reduce((a, b) => a + b)).toBe(224);
    await render("No table");
    expect(host.querySelector("colgroup")).toBeNull();
    expect(disconnect).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    canvas.mockRestore();
    vi.unstubAllGlobals();
  }
});

// REQ-137
it("preserves exported column widths across a merged header", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const source =
    '<table><tr><th colspan="2" data-colwidth="180,240">Title</th></tr>' +
    "<tr><td>A</td><td>B</td></tr></table>";
  try {
    await act(async () =>
      root.render(
        <Document
          location={{ root: "project", file: "table.md" }}
          source={source}
          onLink={vi.fn()}
        />,
      ),
    );
    expect(Array.from(host.querySelectorAll("col"), (col) => col.style.width)).toEqual([
      "180px",
      "240px",
    ]);
    expect(host.querySelector("table")!.style.width).toBe("420px");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    canvas.mockRestore();
    vi.unstubAllGlobals();
  }
});

// REQ-080、REQ-091
it("shares local image reads and code controls while keeping external images out of IPC", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const location = { root: "project", file: "sample.md" };
  const image = vi.fn().mockResolvedValue("data:image/png;base64,AA==");
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("reader", { image });
  const code = "const answer = 42;\n\nconsole.log(answer);";
  const source = [
    "![first](a.png) ![second](a.png) ![external](https://example.org/remote.png)",
    "",
    "~~~js",
    code,
    "~~~",
  ].join("\n");
  try {
    await act(async () =>
      root.render(
        <CodeBlockProvider imageMode="data" writeText={copy}>
          <Document source={source} location={location} onLink={vi.fn()} />
        </CodeBlockProvider>,
      ),
    );
    expect(image).toHaveBeenCalledExactlyOnceWith(location, "a.png");
    expect(host.querySelectorAll('img[src^="data:image/png"]')).toHaveLength(2);
    expect(host.querySelector(".image-label")?.textContent).toBe("external");
    expect(host.querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(3);
    await act(async () => host.querySelector<HTMLButtonElement>(".reader-copy")!.click());
    expect(copy).toHaveBeenCalledExactlyOnceWith(code);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-136、REQ-137
it("renders the same prose and table DOM as an imported read-only note", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const source = [
    "---",
    "title: Sample",
    "---",
    "# Chapter",
    "",
    "**Bold** and *italic* with `code`.",
    "",
    "> Quoted",
    "",
    "1. First",
    "2. Second",
    "   - Nested",
    "",
    "| Left | Right |",
    "|:---|---:|",
    "| Value | 123 |",
  ].join("\n");
  try {
    await act(async () =>
      root.render(
        <>
          <article className="note-content">
            <YgdriaEditor content={markdownToTiptap(source).document} readOnly locale={locale} />
          </article>
          <Document
            location={{ root: "files", file: "note.md" }}
            source={source}
            onLink={vi.fn()}
          />
        </>,
      ),
    );
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    const editors = host.querySelectorAll<HTMLElement>(
      "article.note-content > .ygdria-rich-content > .ygdria-editor.ygdria-document",
    );
    expect(editors).toHaveLength(2);
    expect(editors[1].getAttribute("contenteditable")).toBe("false");
    expect(editors[1].querySelector("h1")?.dataset.heading).toBe("chapter");
    expect(editors[1].querySelector<HTMLElement>("td:last-child p")?.style.textAlign).toBe("right");
    const markup = (editor: HTMLElement) => {
      const copy = editor.cloneNode(true) as HTMLElement;
      copy
        .querySelectorAll("[data-heading]")
        .forEach((node) => node.removeAttribute("data-heading"));
      return copy.innerHTML;
    };
    expect(markup(editors[1])).toEqual(markup(editors[0]));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    canvas.mockRestore();
    vi.unstubAllGlobals();
  }
});
