import { createContext, useContext, useMemo, type ReactNode } from "react";

type CodeBlockKey =
  | "codeLanguage"
  | "footnoteBack"
  | "revealRedacted"
  | "plainCode"
  | "readerDiagram"
  | "readerZoom"
  | "readerPreview"
  | "readerCode"
  | "readerCopyCode"
  | "readerCopySnippet"
  | "readerCopyFailed"
  | "readerZoomIn"
  | "readerZoomOut"
  | "readerFit"
  | "readerActualSize"
  | "linkCopied"
  | "close";

export type DiagramMode = "note" | "reader";

type Host = {
  tr: (key: CodeBlockKey) => string;
  writeText: (text: string) => Promise<void>;
  imageMode: "blob" | "data";
  diagramMode: DiagramMode;
  diagramScope?: object;
  initialDiagram?: string;
};

const defaults: Partial<Record<CodeBlockKey, string>> = {
  readerCopySnippet: "Copy code",
  codeLanguage: "Code language",
  footnoteBack: "Back to text",
  revealRedacted: "Reveal hidden text",
  plainCode: "Plain",
};

const CodeBlockHost = createContext<Host>({
  tr: (key) => defaults[key] ?? key,
  writeText: (text) => navigator.clipboard.writeText(text),
  imageMode: "blob",
  diagramMode: "note",
});

export function useCodeBlockHost() {
  return useContext(CodeBlockHost);
}

// 应用提供翻译、剪贴板和图片策略。嵌套编辑器可以单独指定剪贴板适配器。
export function CodeBlockProvider({
  children,
  tr,
  writeText,
  imageMode,
  diagramMode,
  diagramScope,
  initialDiagram,
}: Partial<Host> & { children: ReactNode }) {
  const parent = useCodeBlockHost();
  const value = useMemo(
    () => ({
      tr: tr ?? parent.tr,
      writeText: writeText ?? parent.writeText,
      imageMode: imageMode ?? parent.imageMode,
      diagramMode: diagramMode ?? parent.diagramMode,
      diagramScope,
      initialDiagram,
    }),
    [parent, tr, writeText, imageMode, diagramMode, diagramScope, initialDiagram],
  );
  return <CodeBlockHost.Provider value={value}>{children}</CodeBlockHost.Provider>;
}
