import {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, protocol, screen, shell, Tray,
} from "electron";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { connectDiscord, forgetDiscord, isConnecting } from "./connect.ts";
import { parseImport } from "./discord.ts";
import { searchKlipy } from "./klipy.ts";
import { Library } from "./library.ts";
import { MEDIA_TYPES } from "./media.ts";
import { downloadUpdate, findUpdate, type Install, type Release } from "./update.ts";
import { THEMES, type Api, type ImportResult, type Settings, type State } from "./shared.ts";

const linux = process.platform === "linux";
const asset = (name: string) => path.join(__dirname, "../assets", name);

if (process.env.GIFBACKUP_DATA) app.setPath("userData", process.env.GIFBACKUP_DATA);

// Native Wayland windows can't choose their position or stay on top; XWayland ones can. Electron picks
// one before any of our code runs, so swap this process for one started with the right argument. This
// isn't a relaunch: it stays the same process, which matters because an AppImage can't start itself again.
if (linux && process.env.DISPLAY && !process.argv.some((a) => a.startsWith("--ozone-platform"))) {
  const { execve } = process as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never };
  try {
    execve?.call(process, process.execPath, [process.execPath, "--ozone-platform=x11", ...process.argv.slice(1)], process.env);
  } catch {
    // Carry on as we are; only window placement suffers.
  }
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  protocol.registerSchemesAsPrivileged([
    { scheme: "gif", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
  ]);
  // Chromium would otherwise fetch spelling dictionaries and components from Google.
  app.commandLine.appendSwitch("disable-component-update");
  app.on("session-created", (ses) => {
    ses.setSpellCheckerLanguages([]);
    ses.setSpellCheckerEnabled(false);
  });
  app.setAppUserModelId("io.github.ksox99.gifbackup");
  void app.whenReady().then(start);
}

let win: BrowserWindow;
let tray: Tray;
let library: Library;
let settings: Settings;
let pinned = false;
let busy = 0; // dialogs and drags take focus; don't treat that as clicking away
let hiddenAt = 0;
let quitting = false;

// ---------- settings ----------

const settingsFile = () => path.join(app.getPath("userData"), "settings.json");

function loadSettings(): Settings {
  const defaults: Settings = {
    theme: "discord", klipyKey: "", preferGif: true, closeAfterCopy: true, autostart: false, autoCheck: true,
    libraryDir: path.join(app.getPath("pictures"), "GIF Backup"), width: 380, height: 560, position: null,
  };
  try {
    return clean({ ...defaults, ...JSON.parse(fs.readFileSync(settingsFile(), "utf8")) }, defaults);
  } catch {
    return defaults;
  }
}

function clean(s: Settings, fallback: Settings): Settings {
  const out = { ...fallback };
  for (const key of Object.keys(fallback) as (keyof Settings)[]) {
    if (typeof s[key] === typeof fallback[key]) (out as Record<string, unknown>)[key] = s[key];
  }
  if (!Number.isInteger(out.position?.x) || !Number.isInteger(out.position?.y)) out.position = null;
  if (!Object.hasOwn(THEMES, out.theme)) out.theme = fallback.theme;
  return out;
}

function saveSettings(): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

function applyAutostart(on: boolean): void {
  if (!app.isPackaged) return;
  if (!linux) {
    app.setLoginItemSettings({ openAtLogin: on, path: process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath, args: ["--hidden"] });
    return;
  }
  const file = path.join(app.getPath("appData"), "autostart", "gif-backup.desktop");
  if (!on) return fs.rmSync(file, { force: true });
  const exec = (process.env.APPIMAGE ?? process.execPath).replace(/(["\\`$])/g, "\\$1").replace(/%/g, "%%");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=GIF Backup\nIcon=gif-backup\nExec="${exec}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
}

// ---------- state ----------

const status = () => ({ pending: library.pending, settings, pinned, version: app.getVersion(), update: updateInfo() });
const fullState = (): State => ({ gifs: library.gifs, ...status() });

let queued: NodeJS.Timeout | undefined;
function pushState(): void {
  // Downloads finish in bursts; one update per burst is enough.
  queued ??= setTimeout(() => {
    queued = undefined;
    if (!win.isDestroyed()) win.webContents.send("state", { ...library.takeChanges(), ...status() } satisfies State);
  }, 100);
}

const message = (text: string) => win.webContents.send("message", text);

function openLibrary(dir: string): Library {
  return new Library(dir, {
    fetch: (url, init) => net.fetch(url, init),
    trash: (file) => shell.trashItem(file),
    preferGif: () => settings.preferGif,
    onChange: pushState,
    onMessage: message,
  });
}

function importText(text: string): ImportResult {
  const items = parseImport(text);
  if (!items.length) throw new Error("No GIFs found in that. Paste the whole response, or a list of links.");
  return library.importBackups(items);
}

// ---------- window ----------

function createWindow(): void {
  win = new BrowserWindow({
    width: settings.width, height: settings.height, minWidth: 320, minHeight: 360,
    show: false, frame: false, skipTaskbar: true, alwaysOnTop: true, maximizable: false, fullscreenable: false,
    title: "GIF Backup", icon: asset("icon.png"), backgroundColor: "#2c2022",
    webPreferences: { preload: path.join(__dirname, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("blur", () => {
    if (!pinned && !busy && !isConnecting()) hide();
  });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    hide();
  });
  win.on("resized", rememberSize);
  void win.loadFile(path.join(__dirname, "renderer/index.html"));
}

function rememberSize(): void {
  const [width, height] = win.getSize() as [number, number];
  if (width === settings.width && height === settings.height) return;
  Object.assign(settings, { width, height });
  saveSettings();
}

function hide(): void {
  if (!win.isVisible()) return;
  rememberSize(); // "resized" isn't emitted on Linux
  rememberPosition();
  hiddenAt = Date.now();
  win.hide();
}

/** Where the window ended up after we placed it, to tell when the user has moved it since. */
let placed: Electron.Rectangle | null = null;
let settling: NodeJS.Timeout | undefined;

function rememberPosition(): void {
  clearTimeout(settling);
  if (!placed) return;
  const now = win.getBounds();
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  // Dragging an edge to resize leaves the opposite edge where it was. Only a real move shifts both.
  const movedX = !near(now.x, placed.x) && !near(now.x + now.width, placed.x + placed.width);
  const movedY = !near(now.y, placed.y) && !near(now.y + now.height, placed.y + placed.height);
  if (movedX || movedY || (settings.position && (!near(now.x, placed.x) || !near(now.y, placed.y)))) {
    settings.position = { x: now.x, y: now.y };
    saveSettings();
  }
  placed = null;
}

function resetPosition(): void {
  placed = null;
  settings.position = null;
  saveSettings();
  if (win.isVisible()) win.hide();
  show();
}

const clamp = (v: number, min: number, max: number) => Math.round(Math.max(min, Math.min(v, max)));

function targetPosition(): { x: number; y: number } {
  const [width, height] = win.getSize() as [number, number];
  if (settings.position) {
    // Exactly where it was left, unless that screen is gone.
    const { bounds } = screen.getDisplayMatching({ ...settings.position, width, height });
    return {
      x: clamp(settings.position.x, bounds.x - width + 80, bounds.x + bounds.width - 80),
      y: clamp(settings.position.y, bounds.y, bounds.y + bounds.height - 60),
    };
  }
  // Linux trays don't report where they are, but the space their panel takes up shows which edge they're on.
  // On Wayland the cursor position is unreliable too, so assume the main screen.
  const icon = tray.getBounds();
  const known = icon.width > 0 && (icon.x !== 0 || icon.y !== 0);
  const display = known ? screen.getDisplayMatching(icon)
    : linux && process.env.WAYLAND_DISPLAY ? screen.getPrimaryDisplay()
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { workArea: area, bounds } = display;
  const left = area.x + 8, right = area.x + area.width - width - 8;
  const top = area.y + 8, bottom = area.y + area.height - height - 8;
  const panelOnTop = area.y > bounds.y && area.y + area.height >= bounds.y + bounds.height;
  const panelOnLeft = area.x > bounds.x && area.x + area.width >= bounds.x + bounds.width;
  if (!known) return { x: panelOnLeft ? left : right, y: panelOnTop ? top : bottom };
  return {
    x: clamp(icon.x + icon.width / 2 - width / 2, left, right),
    y: icon.y + icon.height / 2 > area.y + area.height / 2 ? bottom : top,
  };
}

function show(): void {
  if (!win.isVisible()) {
    library.scan();
    const { x, y } = targetPosition();
    win.setPosition(x, y);
    win.show();
    // Some window managers (KDE) may put new windows in the middle whatever they ask for, but respect a
    // move once they're open. That only becomes visible a moment later, so look again a few times.
    clearTimeout(settling);
    const delays = [30, 70, 150, 250];
    const settle = () => {
      if (!win.isVisible()) return;
      const now = win.getBounds();
      if (!delays.length) placed = now;
      else if (Math.abs(now.x - x) > 2 || Math.abs(now.y - y) > 2) win.setPosition(x, y);
      if (delays.length) settling = setTimeout(settle, delays.shift());
    };
    settling = setTimeout(settle, delays.shift());
  }
  win.show();
  win.focus();
}

function toggle(): void {
  // Clicking the tray blurs (and hides) the window first; don't immediately reopen it.
  if (win.isVisible()) hide();
  else if (Date.now() - hiddenAt > 300) show();
}

function openPanel(panel: "import" | "settings"): void {
  show();
  win.webContents.send("panel", panel);
}

function createTray(): void {
  tray = new Tray(nativeImage.createFromPath(asset(linux ? "tray@2x.png" : "tray.png")));
  tray.setToolTip("GIF Backup");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open", click: show },
    { label: "Back up from Discord…", click: () => openPanel("import") },
    { label: "Open backup folder", click: () => void shell.openPath(library.dir) },
    { label: "Settings", click: () => openPanel("settings") },
    { label: "Move window back to tray", click: resetPosition },
    { type: "separator" },
    { label: "Quit", click: () => app.quit() },
  ]));
  tray.on("click", toggle);
}

// ---------- local files for the grid ----------

function serveGifs(): void {
  protocol.handle("gif", async (req) => {
    const gif = library.get(new URL(req.url).pathname.slice(1));
    const file = gif && library.absolute(gif);
    if (!file) return new Response(null, { status: 404 });
    try {
      const data = await fs.promises.readFile(file);
      const headers: Record<string, string> = {
        "content-type": MEDIA_TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream",
        "accept-ranges": "bytes",
      };
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (!range) return new Response(data, { headers });
      const from = Number(range[1]);
      const to = Math.min(range[2] ? Number(range[2]) : Infinity, data.length - 1);
      if (from > to) return new Response(null, { status: 416 });
      headers["content-range"] = `bytes ${from}-${to}/${data.length}`;
      return new Response(data.subarray(from, to + 1), { status: 206, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

// ---------- updates ----------

const install: Install = process.env.APPIMAGE
  ? "appimage"
  : process.platform === "win32" && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE ? "setup" : "manual";
let release: Release | null = null;
let updating = false;

const updateInfo = () => release && { version: release.version, how: release.file ? ("install" as const) : ("page" as const) };

async function checkUpdate(): Promise<ReturnType<typeof updateInfo>> {
  const found = await findUpdate(app.getVersion(), install, (url, init) => net.fetch(url, init));
  if (!updating) release = found;
  pushState();
  return updateInfo();
}

const DAY = 24 * 60 * 60_000;
let lastCheck = 0;

/** Quiet: being offline is no reason to bother anyone. */
function autoCheck(): void {
  if (!settings.autoCheck || updating || Date.now() - lastCheck < DAY) return;
  lastCheck = Date.now();
  checkUpdate().catch(() => {
    lastCheck = Date.now() - DAY + 60 * 60_000; // try again in an hour
  });
}

async function installUpdate(): Promise<boolean> {
  if (!release) throw new Error("Check for updates first.");
  if (!release.file) {
    await shell.openExternal(release.page);
    return false;
  }
  if (updating) throw new Error("Already updating.");
  updating = true;
  try {
    const appimage = install === "appimage";
    // The running AppImage keeps using the old file until it quits, so it's safe to replace.
    const target = appimage ? process.env.APPIMAGE! : path.join(app.getPath("temp"), `gif-backup-${release.version}-setup.exe`);
    await downloadUpdate(release.file, target, (url, init) => net.fetch(url, init), (percent) => {
      if (!win.isDestroyed()) win.webContents.send("updateProgress", percent);
    });
    // An AppImage can't reliably restart itself, so the user reopens it.
    if (appimage) return true;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(target, ["--updated", "/S", "--force-run"], { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
    app.quit(); // the installer waits for this, then opens the new version
    return false;
  } finally {
    updating = false;
  }
}

// ---------- requests from the UI ----------

type Handlers = Omit<Api, "onState" | "onMessage" | "onOpenPanel" | "onUpdateProgress" | "startDrag" | "setSize" | "hide">;

const handlers: { [K in keyof Handlers]: (...args: Parameters<Handlers[K]>) => Awaited<ReturnType<Handlers[K]>> | ReturnType<Handlers[K]> } = {
  getState: fullState,
  importText,
  connectDiscord: () =>
    connectDiscord(
      (body) => {
        try {
          const { found, added } = importText(body);
          message(`Found ${found} favorites, ${added} new`);
        } catch (e) {
          message((e as Error).message);
        }
      },
      show,
    ),
  forgetDiscord,
  retryFailed: () => library.retryFailed(),
  convertSaved: () => library.convertSaved(),
  addFavorite: (gif) => library.addFavorite(gif),
  setFavorite: (id, on) => library.setFavorite(id, on),
  removeBackup: (id) => library.removeBackup(id),
  edit: (id, name, tags) => library.edit(id, name, tags),
  copy(text) {
    clipboard.writeText(text);
    if (settings.closeAfterCopy && !pinned) setTimeout(hide, 450); // long enough to see "Copied"
  },
  async showInFolder(id) {
    const gif = library.get(id);
    const file = gif && library.absolute(gif);
    if (file) shell.showItemInFolder(file);
  },
  async openFolder() {
    await shell.openPath(library.dir);
  },
  async chooseFolder() {
    busy++;
    try {
      const res = await dialog.showOpenDialog(win, {
        title: "Choose where GIFs are kept", defaultPath: library.dir, properties: ["openDirectory", "createDirectory"],
      });
      const dir = res.filePaths[0];
      if (!dir || dir === library.dir) return;
      const next = openLibrary(dir); // throws if the folder isn't writable, keeping the old one
      library.close();
      library = next;
      settings.libraryDir = dir;
      saveSettings();
      win.webContents.send("state", fullState());
    } finally {
      busy--;
    }
  },
  search(query, page) {
    if (!settings.klipyKey) throw new Error("Add your Klipy key in Settings first.");
    return searchKlipy(settings.klipyKey, query, page, (url, init) => net.fetch(url, init));
  },
  async setSettings(patch) {
    const before = settings;
    settings = { ...clean({ ...settings, ...patch }, settings), libraryDir: before.libraryDir };
    settings.klipyKey = settings.klipyKey.trim();
    if (settings.autostart !== before.autostart) applyAutostart(settings.autostart);
    saveSettings();
    pushState();
    if (settings.autoCheck && !before.autoCheck) {
      lastCheck = 0;
      autoCheck();
    }
  },
  async setPinned(on) {
    pinned = on;
    pushState();
  },
  checkUpdate,
  installUpdate,
  async quit() {
    app.quit();
  },
  async openKlipySignup() {
    await shell.openExternal("https://partner.klipy.com");
  },
};

function start(): void {
  settings = loadSettings();
  Menu.setApplicationMenu(null);
  serveGifs();
  createWindow();
  try {
    library = openLibrary(settings.libraryDir);
  } catch (e) {
    dialog.showErrorBox("GIF Backup", `Can't use the folder ${settings.libraryDir}\n\n${(e as Error).message}`);
    quitting = true;
    return app.quit();
  }
  createTray();
  // Keep the startup entry pointing at this copy: an AppImage may have been moved or replaced.
  if (settings.autostart) applyAutostart(true);

  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(name, async (_e, ...args) => {
      // Returned rather than thrown: Electron prefixes thrown messages with internals.
      try {
        return { ok: await (fn as (...a: unknown[]) => unknown)(...args) };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    });
  }
  ipcMain.on("hide", hide);
  ipcMain.on("setSize", (_e, id, w, h) => library.setSize(id, w, h));
  ipcMain.on("startDrag", (e, id) => {
    const gif = library.get(id);
    const file = gif && library.absolute(gif);
    if (!file) return;
    busy++;
    e.sender.startDrag({ file, icon: asset("tray@2x.png") });
    setTimeout(() => busy--, 500);
  });

  setTimeout(autoCheck, 5000); // let the window and downloads get going first
  setInterval(autoCheck, 10 * 60_000); // short, because timers pause while a computer sleeps

  app.on("second-instance", show);
  app.on("before-quit", () => {
    quitting = true;
    library.close();
  });
  app.on("window-all-closed", () => {});
  if (!process.argv.includes("--hidden")) win.once("ready-to-show", show);
}
