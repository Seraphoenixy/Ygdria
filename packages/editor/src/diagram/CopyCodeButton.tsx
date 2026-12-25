import { useEffect, useState } from "react";
import { Check, Copy, CircleAlert } from "lucide-react";
import { useCodeBlockHost } from "../code-block-host.js";

export function CopyCodeButton({ code, diagram = false }: { code: string; diagram?: boolean }) {
  const { tr, writeText } = useCodeBlockHost();
  const [result, setResult] = useState<"success" | "error">();
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      await writeText(code);
      setResult("success");
    } catch {
      setResult("error");
    }
  }

  const title = tr(diagram ? "readerCopyCode" : "readerCopySnippet");
  const status = result ? tr(result === "success" ? "linkCopied" : "readerCopyFailed") : "";
  const Icon = result === "success" ? Check : result === "error" ? CircleAlert : Copy;
  return (
    <button
      type="button"
      className="reader-copy"
      title={status || title}
      aria-label={title}
      data-result={result}
      onMouseDown={(event) => event.preventDefault()}
      onClick={copy}
    >
      <Icon size={14} />
      <span role="status">{status}</span>
    </button>
  );
}
