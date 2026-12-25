import { zipSync } from "fflate";
import { assetDirectory } from "./archiveAssets";
import type { NoteContent } from "@ygdria/contracts";
import { richNodeToHtml, type RichNode } from "@ygdria/document/markdown";

export type HtmlExportNote = {
  noteId: string;
  sourcePlacementId: string;
  parentSourceId: string | null;
  title: string;
  type: "text" | "code";
  content: unknown;
};

export type HtmlExportLabels = {
  collapse?: string;
  expandSidebar?: string;
  expandOutline?: string;
};

const DEFAULT_LABELS: Required<HtmlExportLabels> = {
  collapse: "Collapse",
  expandSidebar: "Directory",
  expandOutline: "Outline",
};

type HtmlTreeEntry = {
  note: HtmlExportNote;
  path: string;
  ancestors: Array<{ title: string; path: string }>;
  children: HtmlTreeEntry[];
};

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

function safeBaseName(title: string): string {
  return title
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
}

export function htmlDownloadFilename(title: string): string {
  return `${safeBaseName(title) || "ygdria-notes"}.html`;
}

function uniqueBaseName(title: string, fallback: string, usedNames: Set<string>): string {
  const baseName = safeBaseName(title) || fallback;
  let candidate = baseName;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) candidate = `${baseName}-${suffix++}`;
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function encodeHrefPath(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) => (seg === "." || seg === ".." ? seg : encodeURIComponent(seg)))
    .join("/");
}

/** Compute a relative href from one archive file path to another. */
export function relativeArchiveHref(fromPath: string, toPath: string): string {
  const fromDir = fromPath.split("/").slice(0, -1);
  const toParts = toPath.split("/");
  let common = 0;
  while (
    common < fromDir.length &&
    common < toParts.length - 1 &&
    fromDir[common] === toParts[common]
  ) {
    common++;
  }
  const ups = Array<string>(fromDir.length - common).fill("..");
  const rest = toParts.slice(common);
  const joined = [...ups, ...rest].join("/") || toParts.at(-1) || "";
  return encodeHrefPath(joined);
}

function decodeFormula(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function renderNoteBodyHtml(
  note: HtmlExportNote,
  currentPath: string,
  noteIdToPath: Map<string, string>,
): string {
  if (note.type === "code") {
    return `<pre class="ygdria-code-note"><code>${escapeHtml(String(note.content ?? ""))}</code></pre>`;
  }
  const doc = note.content as NoteContent | null;
  if (!doc || !Array.isArray(doc.content)) {
    return "";
  }
  const warnings: string[] = [];
  const rawHtml = doc.content
    .map((child) => richNodeToHtml(child as RichNode, warnings))
    .join("");

  // Resolve internal [[note:id|title]] spans into relative HTML links when target is in the bundle.
  let html = rawHtml.replace(
    /<span\b([^>]*)data-note-id="([^"]*)"([^>]*)><\/span>/gi,
    (_full, before: string, noteId: string, after: string) => {
      const attrs = `${before} ${after}`;
      const titleMatch = /data-note-title="([^"]*)"/i.exec(attrs);
      const label = titleMatch?.[1] || noteId;
      const targetPath = noteIdToPath.get(noteId);
      if (targetPath) {
        const href = relativeArchiveHref(currentPath, targetPath);
        return `<a class="ygdria-note-link" href="${escapeHtml(href)}">${label}</a>`;
      }
      return `<span class="ygdria-note-link is-unresolved" data-note-id="${escapeHtml(noteId)}">${label}</span>`;
    },
  );

  // Render inline/block math placeholders as readable offline math elements.
  html = html.replace(
    /<span\b[^>]*data-ygdria-math-inline[^>]*data-formula="([^"]*)"[^>]*><\/span>/gi,
    (_full, formula: string) =>
      `<code class="ygdria-math-inline">${escapeHtml(decodeFormula(formula))}</code>`,
  );
  html = html.replace(
    /<div\b[^>]*data-ygdria-math-block[^>]*data-formula="([^"]*)"[^>]*><\/div>/gi,
    (_full, formula: string) =>
      `<pre class="ygdria-math-block"><code>${escapeHtml(decodeFormula(formula))}</code></pre>`,
  );

  return html;
}

const SHARED_STYLES = `
:root {
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --border: #d0d7de;
  --sidebar-bg: #f6f8fa;
  --sidebar-width: 300px;
  --outline-width: 240px;
  --accent: #0969da;
  --code-bg: #f6f8fa;
  --th-bg: #f0f3f6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #8b949e;
    --border: #30363d;
    --sidebar-bg: #161b22;
    --accent: #58a6ff;
    --code-bg: #161b22;
    --th-bg: #1c2128;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--bg);
  color: var(--fg);
  line-height: 1.65;
}
.ygdria-shell {
  display: flex;
  min-height: 100vh;
}
.ygdria-sidebar {
  width: var(--sidebar-width);
  min-width: 180px;
  max-width: 600px;
  flex-shrink: 0;
  background: var(--sidebar-bg);
  border-right: 1px solid var(--border);
  padding: 14px 12px;
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
}
.ygdria-sidebar-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}
.ygdria-sidebar-filter {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font-size: 13px;
}
.ygdria-sidebar-toggle {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
}
.ygdria-sidebar-toggle:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.ygdria-main-topbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  position: sticky;
  top: 12px;
  z-index: 10;
  pointer-events: none;
}
.ygdria-sidebar-open, .ygdria-outline-open {
  display: none;
  pointer-events: auto;
  margin-bottom: 14px;
  padding: 7px 14px;
  border: none;
  border-radius: 6px;
  background: var(--accent);
  color: #ffffff;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
}
.ygdria-sidebar-open:hover, .ygdria-outline-open:hover {
  opacity: 0.92;
}
.ygdria-resizer {
  width: 5px;
  flex-shrink: 0;
  cursor: col-resize;
  background: transparent;
  transition: background-color 0.15s;
}
.ygdria-resizer:hover, .ygdria-resizer.is-dragging {
  background: var(--accent);
}
body.is-sidebar-collapsed .ygdria-sidebar,
body.is-sidebar-collapsed #ygdria-resizer {
  display: none;
}
body.is-sidebar-collapsed .ygdria-sidebar-open {
  display: inline-block;
}
body.is-outline-collapsed .ygdria-outline,
body.is-outline-collapsed #ygdria-outline-resizer {
  display: none;
}
body.is-outline-collapsed .ygdria-outline-open {
  display: inline-block;
  margin-left: auto;
}
.ygdria-tree, .ygdria-tree ul {
  list-style: none;
  margin: 0;
  padding-left: 16px;
}
.ygdria-tree { padding-left: 0; }
.ygdria-tree li { margin: 2px 0; }
.ygdria-tree li.is-collapsed > ul { display: none; }
.ygdria-tree-row {
  display: flex;
  align-items: flex-start;
  gap: 2px;
}
.ygdria-tree-toggle {
  width: 20px;
  height: 22px;
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  padding: 0;
  font-size: 13px;
  line-height: 22px;
}
.ygdria-tree-toggle:hover { color: var(--accent); }
.ygdria-tree-spacer {
  width: 18px;
  flex-shrink: 0;
}
.ygdria-tree a {
  flex: 1;
  min-width: 0;
  display: block;
  padding: 3px 6px;
  border-radius: 4px;
  color: var(--fg);
  text-decoration: none;
  font-size: 13px;
  line-height: 1.4;
}
.ygdria-tree a:hover { background: rgba(127, 127, 127, 0.12); }
.ygdria-tree a.is-active {
  background: var(--accent);
  color: #ffffff;
  font-weight: 600;
}
.ygdria-main {
  flex: 1;
  min-width: 0;
  max-width: 920px;
  margin: 0 auto;
  padding: 28px 32px 56px;
}
.ygdria-outline {
  width: var(--outline-width);
  min-width: 180px;
  max-width: 500px;
  flex-shrink: 0;
  background: var(--sidebar-bg);
  border-left: 1px solid var(--border);
  padding: 14px 12px;
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
  font-size: 13px;
}
.ygdria-outline ul {
  list-style: none;
  margin: 0;
  padding-left: 16px;
}
.ygdria-outline > ul { padding-left: 0; }
.ygdria-outline li { margin: 2px 0; }
.ygdria-outline li.is-collapsed > ul { display: none; }
.ygdria-outline a {
  flex: 1;
  min-width: 0;
  display: block;
  padding: 3px 6px;
  border-radius: 4px;
  color: var(--fg);
  text-decoration: none;
  font-size: 13px;
  line-height: 1.4;
}
.ygdria-outline a:hover {
  background: rgba(127, 127, 127, 0.12);
}
.ygdria-article h1[id], .ygdria-article h2[id], .ygdria-article h3[id], .ygdria-article h4[id] {
  scroll-margin-top: 16px;
}
.ygdria-breadcrumb {
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 12px;
}
.ygdria-breadcrumb a {
  color: var(--muted);
  text-decoration: none;
}
.ygdria-breadcrumb a:hover { color: var(--accent); text-decoration: underline; }
.ygdria-title {
  margin: 0 0 20px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
  font-size: 1.75em;
  line-height: 1.3;
}
.ygdria-article h1, .ygdria-article h2, .ygdria-article h3, .ygdria-article h4 {
  margin-top: 1.4em;
  margin-bottom: 0.5em;
  line-height: 1.35;
}
.ygdria-article a { color: var(--accent); text-decoration: none; }
.ygdria-article a:hover { text-decoration: underline; }
.ygdria-note-link.is-unresolved {
  color: var(--muted);
  border-bottom: 1px dashed var(--muted);
}
.ygdria-article blockquote {
  margin: 0.9em 0;
  padding: 0.4em 1em;
  border-left: 3px solid var(--border);
  color: var(--muted);
  background: var(--sidebar-bg);
}
.ygdria-article pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px 14px;
  overflow-x: auto;
  font-size: 13px;
  line-height: 1.5;
}
.ygdria-article code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.ygdria-article table {
  width: 100%;
  border-collapse: collapse;
  margin: 14px 0;
  font-size: 14px;
}
.ygdria-article th, .ygdria-article td {
  border: 1px solid var(--border);
  padding: 7px 10px;
  vertical-align: top;
  text-align: left;
}
.ygdria-article th {
  background: var(--th-bg);
  font-weight: 600;
}
.ygdria-article td > p:first-child,
.ygdria-article th > p:first-child { margin-top: 0; }
.ygdria-article td > p:last-child,
.ygdria-article th > p:last-child { margin-bottom: 0; }
.ygdria-article ul, .ygdria-article ol {
  padding-left: 1.6em;
  margin: 0.4em 0 0.8em;
}
.ygdria-article td ul, .ygdria-article td ol {
  margin: 0.25em 0;
}
.ygdria-children {
  margin-top: 32px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.ygdria-children h2 { font-size: 1.1em; margin: 0 0 10px; }
.ygdria-children ul { margin: 0; padding-left: 1.4em; }
.ygdria-children a { color: var(--accent); text-decoration: none; }
.ygdria-children a:hover { text-decoration: underline; }
.ygdria-pager {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  margin-top: 32px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
  font-size: 14px;
}
.ygdria-pager a { color: var(--accent); text-decoration: none; }
.ygdria-pager a:hover { text-decoration: underline; }
@media (max-width: 960px) {
  .ygdria-shell { flex-direction: column; }
  .ygdria-sidebar { width: 100%; max-width: none; height: auto; position: static; max-height: 40vh; }
  .ygdria-resizer { display: none; }
  .ygdria-main { padding: 20px 16px 32px; }
  .ygdria-outline {
    width: 100%;
    max-width: none;
    height: auto;
    position: static;
    border-left: none;
    border-top: 1px solid var(--border);
    max-height: 35vh;
  }
}
`.trim();

const SIDEBAR_SCRIPT = `
<script>
(function () {
  function relHref(fromPath, toPath) {
    var fromDir = fromPath.split("/").slice(0, -1);
    var toParts = toPath.split("/");
    var common = 0;
    while (common < fromDir.length && common < toParts.length - 1 && fromDir[common] === toParts[common]) {
      common++;
    }
    var ups = [];
    for (var i = 0; i < fromDir.length - common; i++) ups.push("..");
    var joined = ups.concat(toParts.slice(common)).join("/") || toParts[toParts.length - 1] || "";
    return joined.split("/").map(function (s) {
      return (s === "." || s === "..") ? s : encodeURIComponent(s);
    }).join("/");
  }

  function buildTreeDom(nodes, currentPath) {
    var ul = document.createElement("ul");
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var li = document.createElement("li");
      li.setAttribute("data-title", (n.title || "").toLowerCase());
      var row = document.createElement("div");
      row.className = "ygdria-tree-row";
      var hasKids = n.children && n.children.length > 0;
      if (hasKids) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ygdria-tree-toggle";
        btn.setAttribute("aria-expanded", "true");
        btn.textContent = "\u25BE";
        row.appendChild(btn);
      } else {
        var sp = document.createElement("span");
        sp.className = "ygdria-tree-spacer";
        row.appendChild(sp);
      }
      var a = document.createElement("a");
      a.href = relHref(currentPath, n.path);
      a.textContent = n.title;
      if (n.path === currentPath) a.className = "is-active";
      row.appendChild(a);
      li.appendChild(row);
      if (hasKids) li.appendChild(buildTreeDom(n.children, currentPath));
      ul.appendChild(li);
    }
    return ul;
  }

  var sidebarNav = document.querySelector(".ygdria-sidebar .ygdria-tree");
  if (sidebarNav && window.__YGDRIA_TREE__) {
    var curPath = sidebarNav.getAttribute("data-current-path") || "index.html";
    sidebarNav.innerHTML = "";
    sidebarNav.appendChild(buildTreeDom(window.__YGDRIA_TREE__, curPath));
  }

  function initPanel(opts) {
    var rootEl = document.documentElement;
    try {
      var savedW = Number(localStorage.getItem(opts.widthKey));
      if (savedW >= 180 && savedW <= opts.maxW) {
        rootEl.style.setProperty(opts.cssVar, savedW + "px");
      }
      if (localStorage.getItem(opts.collapsedKey) === "1") {
        document.body.classList.add(opts.collapsedClass);
      }
    } catch (e) {}

    var closeBtn = document.getElementById(opts.closeId);
    var openBtn = document.getElementById(opts.openId);
    function setCollapsed(collapsed) {
      document.body.classList.toggle(opts.collapsedClass, collapsed);
      try { localStorage.setItem(opts.collapsedKey, collapsed ? "1" : "0"); } catch (e) {}
    }
    if (closeBtn) closeBtn.addEventListener("click", function () { setCollapsed(true); });
    if (openBtn) openBtn.addEventListener("click", function () { setCollapsed(false); });

    var resizer = document.getElementById(opts.resizerId);
    if (resizer) {
      resizer.addEventListener("mousedown", function (ev) {
        ev.preventDefault();
        resizer.classList.add("is-dragging");
        function calcW(e) {
          var raw = opts.fromRight ? (window.innerWidth - e.clientX) : e.clientX;
          return Math.min(opts.maxW, Math.max(180, raw));
        }
        function onMove(e) {
          rootEl.style.setProperty(opts.cssVar, calcW(e) + "px");
        }
        function onUp(e) {
          resizer.classList.remove("is-dragging");
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          try { localStorage.setItem(opts.widthKey, String(calcW(e))); } catch (err) {}
        }
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
    }

    var rootList = document.querySelector(opts.treeSelector);
    if (!rootList) return;
    var toggles = rootList.querySelectorAll(".ygdria-tree-toggle");
    for (var t = 0; t < toggles.length; t++) {
      toggles[t].addEventListener("click", function () {
        var li = this.closest("li");
        if (!li) return;
        var collapsed = li.classList.toggle("is-collapsed");
        this.textContent = collapsed ? "\u25B8" : "\u25BE";
        this.setAttribute("aria-expanded", collapsed ? "false" : "true");
      });
    }

    var input = document.getElementById(opts.filterId);
    var items = rootList.querySelectorAll("li[data-title]");
    if (input) {
      input.addEventListener("input", function () {
        var q = input.value.trim().toLowerCase();
        for (var i = 0; i < items.length; i++) {
          var li = items[i];
          var match = !q || (li.getAttribute("data-title") || "").indexOf(q) !== -1;
          li.style.display = match ? "" : "none";
          if (match && q) {
            var parent = li.parentElement;
            while (parent && parent !== rootList) {
              if (parent.tagName === "LI") {
                parent.style.display = "";
                parent.classList.remove("is-collapsed");
                var b = parent.querySelector(":scope > .ygdria-tree-row > .ygdria-tree-toggle");
                if (b) {
                  b.textContent = "\u25BE";
                  b.setAttribute("aria-expanded", "true");
                }
              }
              parent = parent.parentElement;
            }
          }
        }
      });
    }
  }

  initPanel({
    widthKey: "ygdria-export-sidebar-width",
    collapsedKey: "ygdria-export-sidebar-collapsed",
    collapsedClass: "is-sidebar-collapsed",
    cssVar: "--sidebar-width",
    maxW: 600,
    fromRight: false,
    closeId: "ygdria-sidebar-close",
    openId: "ygdria-sidebar-open",
    resizerId: "ygdria-resizer",
    treeSelector: ".ygdria-sidebar .ygdria-tree",
    filterId: "ygdria-filter",
  });

  initPanel({
    widthKey: "ygdria-export-outline-width",
    collapsedKey: "ygdria-export-outline-collapsed",
    collapsedClass: "is-outline-collapsed",
    cssVar: "--outline-width",
    maxW: 500,
    fromRight: true,
    closeId: "ygdria-outline-close",
    openId: "ygdria-outline-open",
    resizerId: "ygdria-outline-resizer",
    treeSelector: ".ygdria-outline",
    filterId: "ygdria-outline-filter",
  });

  var active = document.querySelector(".ygdria-sidebar .ygdria-tree a.is-active");
  if (active && active.scrollIntoView) active.scrollIntoView({ block: "center" });
})();
</script>
`.trim();

function renderSharedTreeJson(entries: HtmlTreeEntry[]): unknown[] {
  return entries.map((entry) => ({
    title: entry.note.title,
    path: entry.path,
    ...(entry.children.length > 0 ? { children: renderSharedTreeJson(entry.children) } : {}),
  }));
}

type OutlineNode = {
  level: number;
  id: string;
  text: string;
  children: OutlineNode[];
};

function renderOutlineNodes(nodes: OutlineNode[]): string {
  if (!nodes.length) return "";
  return nodes
    .map((node) => {
      const hasKids = node.children.length > 0;
      const toggle = hasKids
        ? '<button type="button" class="ygdria-tree-toggle" aria-expanded="true">&#9662;</button>'
        : '<span class="ygdria-tree-spacer"></span>';
      const childList = hasKids ? `<ul>${renderOutlineNodes(node.children)}</ul>` : "";
      return `<li data-title="${escapeHtml(node.text.toLowerCase())}"><div class="ygdria-tree-row">${toggle}<a href="#${escapeHtml(node.id)}">${escapeHtml(node.text)}</a></div>${childList}</li>`;
    })
    .join("");
}

function extractOutlineAndAnchorHeadings(
  bodyHtml: string,
  labels: Required<HtmlExportLabels> = DEFAULT_LABELS,
): {
  bodyHtml: string;
  outlineHtml: string;
} {
  const headings: Array<{ level: number; id: string; text: string }> = [];
  let seq = 0;
  const anchoredHtml = bodyHtml.replace(
    /<h([1-4])(\b[^>]*)>([\s\S]*?)<\/h\1>/gi,
    (full, levelStr: string, rawAttrs: string, inner: string) => {
      const plain = inner.replace(/<[^>]+>/g, "").trim();
      if (!plain) return full;
      seq += 1;
      const idMatch = /\bid="([^"]+)"/i.exec(rawAttrs);
      const id = idMatch?.[1] ?? `h-${seq}`;
      headings.push({ level: Number(levelStr), id, text: plain });
      if (idMatch) return full;
      return `<h${levelStr}${rawAttrs} id="${id}">${inner}</h${levelStr}>`;
    },
  );
  if (!headings.length) {
    return { bodyHtml: anchoredHtml, outlineHtml: "" };
  }
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const h of headings) {
    const node: OutlineNode = { ...h, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }
  const outlineHtml = [
    '<div class="ygdria-resizer" id="ygdria-outline-resizer" role="separator" aria-orientation="vertical"></div>',
    '<aside class="ygdria-outline" aria-label="Outline">',
    `<div class="ygdria-sidebar-head"><input id="ygdria-outline-filter" class="ygdria-sidebar-filter" type="search" placeholder="Filter..." /><button type="button" id="ygdria-outline-close" class="ygdria-sidebar-toggle" title="Collapse outline">${escapeHtml(labels.collapse)} &#187;</button></div>`,
    `<ul>${renderOutlineNodes(roots)}</ul>`,
    "</aside>",
  ].join("");
  return { bodyHtml: anchoredHtml, outlineHtml };
}

function buildHtmlPage(options: {
  title: string;
  bodyHtml: string;
  styleTag: string;
  currentPath?: string;
  treeScriptSrc?: string;
  hasSidebar?: boolean;
  outlineHtml?: string;
  breadcrumbHtml?: string;
  childrenHtml?: string;
  pagerHtml?: string;
  includeScript?: boolean;
  labels?: Required<HtmlExportLabels>;
}): string {
  const labels = options.labels ?? DEFAULT_LABELS;
  const sidebar = options.hasSidebar
    ? `<aside class="ygdria-sidebar"><div class="ygdria-sidebar-head"><input id="ygdria-filter" class="ygdria-sidebar-filter" type="search" placeholder="Filter..." /><button type="button" id="ygdria-sidebar-close" class="ygdria-sidebar-toggle" title="Collapse sidebar">&#171; ${escapeHtml(labels.collapse)}</button></div><nav class="ygdria-tree" data-current-path="${escapeHtml(options.currentPath ?? "")}"></nav></aside><div class="ygdria-resizer" id="ygdria-resizer" role="separator" aria-orientation="vertical"></div>`
    : "";
  const openSidebarBtn = options.hasSidebar
    ? `<button type="button" id="ygdria-sidebar-open" class="ygdria-sidebar-open" title="Expand sidebar">&#9776; ${escapeHtml(labels.expandSidebar)}</button>`
    : "";
  const openOutlineBtn = options.outlineHtml
    ? `<button type="button" id="ygdria-outline-open" class="ygdria-outline-open" title="Expand outline">&#9776; ${escapeHtml(labels.expandOutline)}</button>`
    : "";
  const topbar =
    openSidebarBtn || openOutlineBtn
      ? `<div class="ygdria-main-topbar">${openSidebarBtn}${openOutlineBtn}</div>`
      : "";
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(options.title)}</title>`,
    options.styleTag,
    "</head>",
    "<body>",
    '<div class="ygdria-shell">',
    sidebar,
    '<main class="ygdria-main">',
    topbar,
    options.breadcrumbHtml ?? "",
    `<h1 class="ygdria-title">${escapeHtml(options.title)}</h1>`,
    `<article class="ygdria-article">${options.bodyHtml}</article>`,
    options.childrenHtml ?? "",
    options.pagerHtml ?? "",
    "</main>",
    options.outlineHtml ?? "",
    "</div>",
    options.treeScriptSrc ? `<script src="${escapeHtml(options.treeScriptSrc)}"></script>` : "",
    options.includeScript ? SIDEBAR_SCRIPT : "",
    "</body>",
    "</html>",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Export a single note as a self-contained HTML document with inline styles. */
export function buildSingleHtmlExportDocument(
  note: HtmlExportNote,
  labels?: HtmlExportLabels,
): string {
  const resolvedLabels: Required<HtmlExportLabels> = { ...DEFAULT_LABELS, ...labels };
  const rawBody = renderNoteBodyHtml(note, htmlDownloadFilename(note.title), new Map());
  const { bodyHtml, outlineHtml } = extractOutlineAndAnchorHeadings(rawBody, resolvedLabels);
  return buildHtmlPage({
    title: note.title,
    bodyHtml,
    outlineHtml,
    styleTag: `<style>${SHARED_STYLES}</style>`,
    includeScript: Boolean(outlineHtml),
    labels: resolvedLabels,
  });
}

/** Export a note subtree as an offline navigable HTML bundle ZIP archive. */
export function buildHtmlExportArchive(
  notes: readonly HtmlExportNote[],
  labels?: HtmlExportLabels,
  files: Record<string, Uint8Array> = {},
): Uint8Array {
  const resolvedLabels: Required<HtmlExportLabels> = { ...DEFAULT_LABELS, ...labels };
  const encoder = new TextEncoder();
  files["assets/style.css"] = encoder.encode(SHARED_STYLES);

  const exportedIds = new Set(notes.map((n) => n.sourcePlacementId));
  const childrenByParent = new Map<string | null, HtmlExportNote[]>();
  for (const note of notes) {
    const parentId =
      note.parentSourceId && exportedIds.has(note.parentSourceId) ? note.parentSourceId : null;
    childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), note]);
  }

  const noteIdToPath = new Map<string, string>();
  const flatEntries: HtmlTreeEntry[] = [];

  const assignPaths = (
    note: HtmlExportNote,
    basePath: string,
    siblingNames: Set<string>,
    ancestors: Array<{ title: string; path: string }>,
  ): HtmlTreeEntry => {
    const baseName = uniqueBaseName(
      note.title,
      `note-${note.sourcePlacementId.slice(0, 8)}`,
      siblingNames,
    );
    const filePath = `${basePath}${baseName}.html`;
    if (!noteIdToPath.has(note.noteId)) {
      noteIdToPath.set(note.noteId, filePath);
    }
    const entry: HtmlTreeEntry = {
      note,
      path: filePath,
      ancestors,
      children: [],
    };
    flatEntries.push(entry);
    const childSiblingNames = new Set<string>();
    const nextAncestors = [...ancestors, { title: note.title, path: filePath }];
    entry.children = (childrenByParent.get(note.sourcePlacementId) ?? []).map((child) =>
      assignPaths(child, `${basePath}${baseName}/`, childSiblingNames, nextAncestors),
    );
    return entry;
  };

  const rootNames = new Set<string>(["index", assetDirectory]);
  const roots = (childrenByParent.get(null) ?? []).map((root) =>
    assignPaths(root, "", rootNames, []),
  );

  // Serialize shared directory tree once (O(M) instead of O(M^2) per-page HTML).
  files["assets/tree.js"] = encoder.encode(
    `window.__YGDRIA_TREE__ = ${JSON.stringify(renderSharedTreeJson(roots))};`,
  );

  for (let idx = 0; idx < flatEntries.length; idx++) {
    const entry = flatEntries[idx];
    const cssHref = relativeArchiveHref(entry.path, "assets/style.css");
    const treeScriptHref = relativeArchiveHref(entry.path, "assets/tree.js");

    const breadcrumbHtml = entry.ancestors.length
      ? `<nav class="ygdria-breadcrumb">${entry.ancestors
          .map(
            (anc) =>
              `<a href="${escapeHtml(relativeArchiveHref(entry.path, anc.path))}">${escapeHtml(anc.title)}</a>`,
          )
          .join(" / ")} / <span>${escapeHtml(entry.note.title)}</span></nav>`
      : "";

    const childrenHtml = entry.children.length
      ? `<section class="ygdria-children"><h2>Sub-notes (${entry.children.length})</h2><ul>${entry.children
          .map(
            (child) =>
              `<li><a href="${escapeHtml(relativeArchiveHref(entry.path, child.path))}">${escapeHtml(child.note.title)}</a></li>`,
          )
          .join("")}</ul></section>`
      : "";

    const prev = idx > 0 ? flatEntries[idx - 1] : undefined;
    const next = idx + 1 < flatEntries.length ? flatEntries[idx + 1] : undefined;
    const pagerHtml =
      prev || next
        ? `<nav class="ygdria-pager"><span>${prev ? `<a href="${escapeHtml(relativeArchiveHref(entry.path, prev.path))}">&larr; ${escapeHtml(prev.note.title)}</a>` : ""}</span><span>${next ? `<a href="${escapeHtml(relativeArchiveHref(entry.path, next.path))}">${escapeHtml(next.note.title)} &rarr;</a>` : ""}</span></nav>`
        : "";

    const rawBody = renderNoteBodyHtml(entry.note, entry.path, noteIdToPath);
    const { bodyHtml, outlineHtml } = extractOutlineAndAnchorHeadings(rawBody, resolvedLabels);
    const pageHtml = buildHtmlPage({
      title: entry.note.title,
      bodyHtml,
      outlineHtml,
      styleTag: `<link rel="stylesheet" href="${escapeHtml(cssHref)}">`,
      currentPath: entry.path,
      treeScriptSrc: treeScriptHref,
      hasSidebar: true,
      breadcrumbHtml,
      childrenHtml,
      pagerHtml,
      includeScript: true,
      labels: resolvedLabels,
    });
    files[entry.path] = encoder.encode(pageHtml);
  }

  // Root index.html linking to exported root(s)
  const indexTitle = roots.length === 1 ? roots[0].note.title : "Ygdria Notes";
  const indexBody =
    roots.length === 1
      ? `<p><a href="${escapeHtml(encodeHrefPath(roots[0].path))}">${escapeHtml(roots[0].note.title)}</a></p>`
      : `<ul>${roots
          .map(
            (r) =>
              `<li><a href="${escapeHtml(encodeHrefPath(r.path))}">${escapeHtml(r.note.title)}</a></li>`,
          )
          .join("")}</ul>`;
  files["index.html"] = encoder.encode(
    buildHtmlPage({
      title: indexTitle,
      bodyHtml: indexBody,
      styleTag: '<link rel="stylesheet" href="assets/style.css">',
      currentPath: "index.html",
      treeScriptSrc: "assets/tree.js",
      hasSidebar: true,
      includeScript: true,
      labels: resolvedLabels,
    }),
  );

  return zipSync(files);
}
