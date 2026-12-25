import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Location, Reader } from "../api";

const reader: Reader = {
  windowControl: (action) => ipcRenderer.invoke("window-control", action),
  pick: (folder) => ipcRenderer.invoke("pick", folder),
  drop: (file) => ipcRenderer.invoke("drop", webUtils.getPathForFile(file)),
  list: (location) => ipcRenderer.invoke("list", location),
  read: (location) => ipcRenderer.invoke("read", location),
  image: (location, link) => ipcRenderer.invoke("image", location, link),
  follow: (location, link) => ipcRenderer.invoke("follow", location, link),
  watch: (location) => ipcRenderer.send("watch", location),
  edit: (location) => ipcRenderer.invoke("edit", location),
  exportPdf: (name) => ipcRenderer.invoke("pdf", name),
  copyText: (text) => ipcRenderer.invoke("copy-text", text),
  listen(open, changed) {
    const onOpen = (_event: unknown, location: Location | null, multiple: boolean) =>
      open(location, multiple);
    const onChange = () => changed();
    ipcRenderer.on("open", onOpen);
    ipcRenderer.on("changed", onChange);
    ipcRenderer.send("ready");
    return () => {
      ipcRenderer.off("open", onOpen);
      ipcRenderer.off("changed", onChange);
    };
  },
};
contextBridge.exposeInMainWorld("reader", reader);
