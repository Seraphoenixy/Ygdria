import { Mark, Node } from "@tiptap/core";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import { NoteReference } from "./NoteReference.js";
import { Redacted } from "./Redacted.js";

/** External files may only navigate and load images through their host. */
export type ExternalDocument = {
  diagramScope?: object;
  initialDiagram?: string;
  onLink: (href: string, newTab?: boolean) => void;
  onImageError: (image: HTMLImageElement, source: string) => void;
  onRendered?: (root: HTMLElement) => void;
  revealLabel: string;
};

export function activateFileLink(event: MouseEvent, host?: ExternalDocument) {
  if (!host || !(event.target instanceof Element)) return false;
  const link = event.target.closest<HTMLAnchorElement>("a[data-link]");
  if (!link) return false;
  event.preventDefault();
  if (event.button === 1 || event.ctrlKey || event.metaKey) host.onLink(link.dataset.link!, true);
  else host.onLink(link.dataset.link!);
  return true;
}

const FileLink = Link.extend({
  renderHTML({ HTMLAttributes }) {
    const { href, title } = HTMLAttributes;
    return ["a", { href: "#", "data-link": href, title }, 0];
  },
}).configure({ openOnClick: false, autolink: false });

const FileImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const { src, alt, title, width, height } = HTMLAttributes;
    return ["img", { "data-ygdria-source": src, alt, title, width, height }];
  },
});

const FileInlineImage = FileImage.extend({ name: "fileInlineImage" }).configure({ inline: true });

const FileReference = NoteReference.extend({
  renderHTML({ node }) {
    return ["span", { class: "note-reference" }, node.attrs.title || node.attrs.noteId || ""];
  },
});

const FileAnchor = Node.create({
  name: "fileAnchor",
  inline: true,
  group: "inline",
  atom: true,
  addAttributes: () => ({ anchor: { default: "" } }),
  renderHTML: ({ node }) => ["span", { "data-anchor": node.attrs.anchor }],
});

const FileDetails = Node.create({
  name: "fileDetails",
  group: "block",
  content: "block*",
  addAttributes: () => ({ open: { default: false } }),
  renderHTML: ({ node }) => ["details", node.attrs.open ? { open: "" } : {}, 0],
});
const FileSummary = Node.create({
  name: "fileSummary",
  group: "block",
  content: "inline*",
  renderHTML: () => ["summary", 0],
});
const FileKeyboard = Mark.create({
  name: "fileKeyboard",
  renderHTML: () => ["kbd", 0],
});

export function externalExtensions(label: string) {
  return [
    FileLink,
    FileImage,
    FileInlineImage,
    FileReference,
    FileAnchor,
    FileDetails,
    FileSummary,
    FileKeyboard,
    Redacted.extend({
      renderHTML() {
        return [
          "span",
          {
            class: "ygdria-redacted",
            "data-ygdria-redacted": "",
            role: "button",
            tabindex: "0",
            "aria-label": label,
          },
          0,
        ];
      },
    }),
  ];
}
