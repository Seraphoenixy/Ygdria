import { memo, useCallback, useLayoutEffect, useMemo } from "react";
import GithubSlugger from "github-slugger";
import { isCodeTooLarge, StaticCodeBlock, YgdriaEditor, type RichNode } from "@ygdria/editor";
import { isDiagram, prepareDiagram } from "@ygdria/editor/diagram";
import { headingText } from "@ygdria/editor/reading";
import { parseFile } from "./markdown";
import type { Location } from "../api";
import { key } from "@ygdria/client-core/reader";
import { locale, tr } from "./i18n";
import { documentLanguage } from "./language";

const externalImage = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;
// 同一窗口重读文件时，按图表源码和主题复用有限数量的预览。
const diagramScope = {};

// 编辑器挂载前只预绘制文首短段落后的第一张图。复杂内容由视口观察器判断。
function firstDiagram(blocks: RichNode[]) {
  let remaining = 800;
  for (const block of blocks.slice(0, 10)) {
    if (block.type === "codeBlock") {
      const code = block.content?.map((node) => node.text).join("") ?? "";
      if (isDiagram(String(block.attrs?.language ?? ""), code) && !isCodeTooLarge(code))
        return code;
      return;
    }
    if (block.type !== "paragraph" && block.type !== "heading") return;
    for (const child of block.content ?? []) {
      if (child.type !== "text") return;
      remaining -= child.text?.length ?? 0;
      if (remaining < 0) return;
    }
  }
}

function missingImage(element: HTMLImageElement, link: string) {
  const label = document.createElement("span");
  label.className = "image-label";
  label.textContent =
    element.alt || tr(externalImage.test(link) ? "readerExternal" : "readerMissingImage");
  label.title = link;
  element.replaceWith(label);
}

type DocumentProps = {
  location: Location;
  source: string;
  onLink: (link: string, newTab?: boolean) => void;
  onReady?: () => void;
  startAtTop?: boolean;
};

export const Document = memo(function Document(props: DocumentProps) {
  const { location, source, onReady } = props;
  const language = documentLanguage(location.file);
  useLayoutEffect(() => {
    if (language !== "markdown") onReady?.();
  }, [language, source, onReady]);
  if (language === "markdown") return <MarkdownDocument {...props} />;
  return (
    <article className="note-content note-content-code">
      <div className="code-note-editor">
        <div className="ygdria-document ygdria-editor code-note-document">
          <StaticCodeBlock code={source} language={language} maxNumberedLines={10000} />
        </div>
      </div>
    </article>
  );
});

function MarkdownDocument({ location, source, onLink, onReady, startAtTop }: DocumentProps) {
  const id = key(location);
  const content = useMemo(() => {
    try {
      return parseFile(id, source);
    } catch {
      return {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: tr("readerSource") }] },
          { type: "codeBlock", content: source ? [{ type: "text", text: source }] : [] },
        ],
      };
    }
  }, [id, source]);
  const initialDiagram = useMemo(
    () => (startAtTop ? firstDiagram((content.content ?? []) as RichNode[]) : undefined),
    [content, startAtTop],
  );
  useLayoutEffect(() => {
    if (initialDiagram) return prepareDiagram(initialDiagram, diagramScope);
  }, [initialDiagram]);
  const resolveImageSrc = useCallback(
    async (link: string) => {
      if (/^data:image\/(?:png|gif|jpeg|webp);base64,/i.test(link)) return link;
      if (externalImage.test(link.trim())) throw new Error("External image");
      return window.reader.image(location, link);
    },
    [location],
  );
  const onRendered = useCallback(
    (root: HTMLElement) => {
      const slugger = new GithubSlugger();
      root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6").forEach((heading, index) => {
        heading.dataset.heading = slugger.slug(headingText(heading)) || "section-" + index;
      });
      root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((input) => {
        input.disabled = true;
      });
      onReady?.();
    },
    [onReady],
  );

  return (
    <article className="note-content">
      <YgdriaEditor
        content={content}
        documentId={id}
        locale={locale}
        readOnly
        resolveImageSrc={resolveImageSrc}
        externalDocument={{
          diagramScope,
          initialDiagram,
          onLink,
          onRendered,
          onImageError: missingImage,
          revealLabel: tr("revealRedacted"),
        }}
      />
    </article>
  );
}
