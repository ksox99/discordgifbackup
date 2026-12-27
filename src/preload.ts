import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { Api } from "./shared.ts";

const on = (channel: string) => (cb: (value: never) => void) => {
  ipcRenderer.on(channel, (_e: IpcRendererEvent, value) => cb(value as never));
};
const call = (name: string) => async (...args: unknown[]) => {
  const res = (await ipcRenderer.invoke(name, ...args)) as { ok?: unknown; error?: string };
  if (res.error !== undefined) throw new Error(res.error);
  return res.ok;
};

const calls = [
  "getState", "importText", "connectDiscord", "forgetDiscord", "retryFailed", "convertSaved", "addFavorite", "setFavorite",
  "removeBackup", "edit", "copy", "showInFolder", "openFolder", "chooseFolder", "search", "setSettings",
  "setPinned", "openKlipySignup", "checkUpdate", "installUpdate", "quit",
] satisfies (keyof Api)[];

contextBridge.exposeInMainWorld("api", {
  ...Object.fromEntries(calls.map((name) => [name, call(name)])),
  onState: on("state"),
  onMessage: on("message"),
  onUpdateProgress: on("updateProgress"),
  onOpenPanel: on("panel"),
  startDrag: (id: string) => ipcRenderer.send("startDrag", id),
  setSize: (id: string, w: number, h: number) => ipcRenderer.send("setSize", id, w, h),
  hide: () => ipcRenderer.send("hide"),
});
