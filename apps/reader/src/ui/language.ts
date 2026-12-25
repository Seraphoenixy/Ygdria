import { basename } from "@ygdria/client-core/reader";
import { CODE_LANGUAGES, normalizeCodeLanguage } from "@ygdria/editor";
import { isMarkdown } from "../format";

const names = new Map([
  ["dockerfile", "dockerfile"],
  ["makefile", "makefile"],
  ["cmakelists.txt", "cmake"],
  ["nginx.conf", "nginx"],
  ["gnumakefile", "makefile"],
  [".bashrc", "bash"],
  [".zshrc", "bash"],
  [".env", "ini"],
]);

const extensions = new Map([
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["jsonc", "json"],
  ["jsonl", "json"],
  ["xml", "html"],
  ["svg", "html"],
  ["py", "python"],
  ["pyw", "python"],
  ["rs", "rust"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  ["h", "c"],
  ["cc", "cpp"],
  ["cxx", "cpp"],
  ["hpp", "cpp"],
  ["hxx", "cpp"],
  ["zsh", "bash"],
  ["mk", "makefile"],
  ["mmd", "mermaid"],
]);

export function documentLanguage(file: string) {
  if (isMarkdown(file)) return "markdown";
  const name = basename(file).toLowerCase();
  const suffix = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  const language = names.get(name) ?? extensions.get(suffix) ?? normalizeCodeLanguage(suffix);
  return CODE_LANGUAGES.some((item) => item.value === language) ? language : "plaintext";
}
