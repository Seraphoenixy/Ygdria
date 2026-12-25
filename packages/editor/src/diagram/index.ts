export { Diagram } from "./Diagram.js";
export { preloadDiagram, prepareDiagram, warmFlowchart } from "./renderDiagram.js";
export { CopyCodeButton } from "./CopyCodeButton.js";

export function isDiagram(language: string, code: string) {
  if (language.toLowerCase() === "mermaid") return true;
  // 兼容被标为 less 的流程图。普通 Less 代码仍按原语言显示。
  return (
    language.toLowerCase() === "less" &&
    /^\s*flowchart[ \t]+(?:TD|TB|BT|LR|RL)[ \t]*(?:\r?\n|;)/.test(code) &&
    /-->|-\.->|==>/.test(code)
  );
}
