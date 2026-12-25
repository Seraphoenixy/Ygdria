import { CodeNoteEditor } from "@ygdria/editor";
import { createRoot } from "react-dom/client";

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function textTop(node: Node, start: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + 1);
  return range.getBoundingClientRect().top;
}

// 行号文本中的换行可能被编辑器样式折叠，必须比较排版后的字符坐标。
// @case code-lines REQ-019
export async function checkCodeLines() {
  const pane = document.createElement("div");
  pane.className = "document-scroll";
  pane.style.cssText = "position:fixed;inset:0;visibility:hidden";
  document.body.append(pane);
  const root = createRoot(pane);
  const row = "const value = 1;\n";
  const count = 34759;
  const source = row.repeat(count - 1) + "end";
  const render = (readOnly: boolean) =>
    root.render(
      <article className="note-content note-content-code">
        <CodeNoteEditor code={source} readOnly={readOnly} />
      </article>,
    );
  try {
    render(true);
    const deadline = performance.now() + 8000;
    const numbers = () => pane.querySelector(".is-fixed-lines .ygdria-code-block-gutter span");
    while (!numbers()?.textContent) {
      if (performance.now() > deadline) throw new Error("Missing large code note line numbers");
      await frame();
    }
    await document.fonts.ready;
    const checkLine = async (line: number) => {
      const code = document
        .createTreeWalker(pane.querySelector("pre")!, NodeFilter.SHOW_TEXT)
        .nextNode()!;
      const offset = (line - 1) * row.length;
      if (line > 2) {
        pane.scrollTop +=
          textTop(code, offset) - pane.getBoundingClientRect().top - pane.clientHeight / 2;
        await frame();
        await frame();
      }
      const labels = numbers()!.firstChild!;
      const start = labels.textContent!.search(new RegExp("^" + line + "$", "m"));
      if (start < 0 || Math.abs(textTop(labels, start) - textTop(code, offset)) > 1) {
        throw new Error("Code and line number are misaligned at line " + line);
      }
    };
    for (const line of [1, 2, 17000, count]) await checkLine(line);
    pane.style.width = "390px";
    render(false);
    await frame();
    await frame();
    if (!pane.querySelector('.code-note-document[contenteditable="true"]'))
      throw new Error("Code note did not enter edit mode");
    await checkLine(25000);
    await checkLine(25001);
  } finally {
    root.unmount();
    pane.remove();
  }
}
