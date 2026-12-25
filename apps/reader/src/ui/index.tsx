import { createRoot } from "react-dom/client";
import { CodeBlockProvider } from "@ygdria/editor/code-block-host";
import { App } from "./App";
import { locale, tr } from "./i18n";
import "./reader.css";

document.documentElement.lang = locale;
createRoot(document.getElementById("root")!).render(
  <CodeBlockProvider
    tr={tr}
    imageMode="data"
    diagramMode="reader"
    writeText={window.reader.copyText}
  >
    <App />
  </CodeBlockProvider>,
);
