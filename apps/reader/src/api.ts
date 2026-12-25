import type { Location } from "@ygdria/client-core/reader";
export type { Location };
export type Entry = { name: string; directory: boolean };
export type Reader = {
  windowControl: (action: "minimize" | "toggle-maximize" | "close") => Promise<boolean>;
  pick: (folder: boolean) => Promise<Location | null>;
  drop: (file: File) => Promise<Location>;
  listen: (
    open: (location: Location | null, multiple: boolean) => void,
    changed: () => void,
  ) => () => void;
  list: (location: Location) => Promise<Entry[]>;
  read: (location: Location) => Promise<string>;
  image: (location: Location, link: string) => Promise<string>;
  follow: (location: Location, link: string) => Promise<Location | null>;
  watch: (location: Location | null) => void;
  exportPdf: (name: string) => Promise<void>;
  copyText: (text: string) => Promise<void>;
  edit: (location: Location) => Promise<void>;
};

declare global {
  interface Window {
    reader: Reader;
  }
}
