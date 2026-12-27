import { BrowserWindow, session, shell } from "electron";

const PARTITION = "persist:discord";
const URL_ = process.env.GIFBACKUP_DISCORD_URL ?? "https://discord.com/app";

let win: BrowserWindow | null = null;

export const isConnecting = () => win !== null;

/**
 * Shows Discord's normal website and waits for the page itself to load the favorites list.
 *
 * This is deliberately passive. It looks at exactly one response (settings-proto/2), runs no
 * script in the page, reads no token, headers or cookies, and sends no requests.
 */
export function connectDiscord(onFavorites: (body: string) => void, onClosed: () => void): void {
  if (win) {
    win.focus();
    return;
  }
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);

  const w = new BrowserWindow({
    width: 1100, height: 760, autoHideMenuBar: true,
    title: "Log in, then open Discord's GIF picker. This window closes by itself.",
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win = w;
  w.on("page-title-updated", (e) => e.preventDefault());
  w.on("closed", () => {
    win = null;
    onClosed();
  });

  const home = new URL(URL_).origin;
  const external = (url: string) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
  };
  w.webContents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (e) => {
    if (new URL(e.url).origin === home) return;
    e.preventDefault();
    external(e.url);
  });

  const dbg = w.webContents.debugger;
  const waiting = new Set<string>();
  dbg.attach("1.3");
  dbg.on("message", (_e, method, params) => {
    if (method === "Network.requestWillBeSent") {
      const { url, method: verb } = params.request;
      if (verb === "GET" && isFavoritesUrl(url, home)) waiting.add(params.requestId);
    } else if (method === "Network.loadingFinished" && waiting.delete(params.requestId)) {
      void dbg
        .sendCommand("Network.getResponseBody", { requestId: params.requestId })
        .then(({ body, base64Encoded }) => {
          const text = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
          // Error replies also land here; keep waiting if this isn't the list.
          if (!/"settings"\s*:/.test(text) || w.isDestroyed()) return;
          onFavorites(text);
          w.close();
        })
        .catch(() => {});
    }
  });
  // The debugger only answers once some page exists, and must be listening before Discord loads.
  void w.loadURL("about:blank")
    .then(() => dbg.sendCommand("Network.enable"))
    .then(() => w.loadURL(URL_))
    .catch(() => {}); // load failures show Chromium's own error page
}

function isFavoritesUrl(raw: string, home: string): boolean {
  const url = URL.parse(raw);
  return url?.origin === home && /^\/api\/v\d+\/users\/@me\/settings-proto\/2$/.test(url.pathname);
}

/** Logs the login window out by deleting everything it stored. */
export async function forgetDiscord(): Promise<void> {
  win?.close();
  const ses = session.fromPartition(PARTITION);
  await ses.clearStorageData();
  await ses.clearCache();
}
