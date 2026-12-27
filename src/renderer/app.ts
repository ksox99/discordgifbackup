import { matches, THEMES, type Api, type Gif, type RemoteGif, type Settings, type State, type Theme, type Update } from "../shared.ts";
import { convertible } from "../media.ts";
import { Masonry } from "./masonry.ts";

declare global {
  interface Window { api: Api }
}
const api = window.api;

type Tab = "library" | "search";
interface Tile { key: string; name: string; link: string; width: number; height: number; gif?: Gif; remote?: RemoteGif }

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const scroller = $("#scroller"), grid = $("#grid"), empty = $("#empty"), menu = $("#menu"), toastBox = $("#toast");
const query = $<HTMLInputElement>("#query");
const dialogs = { import: $<HTMLDialogElement>("#import"), settings: $<HTMLDialogElement>("#settings"), edit: $<HTMLDialogElement>("#edit") };

const library = new Map<string, Gif>();
let settings: Settings;
let pending = 0;
let pinned = false;
let tab: Tab = "library";
const queries: Record<Tab, string> = { library: "", search: "" };

// ---------- grid ----------

let tiles: Tile[] = [];
let layout = new Masonry([], 100);
const mounted = new Map<string, { el: HTMLElement; tile: Tile; timer: number }>();

function currentTiles(): Tile[] {
  if (tab === "search") {
    return remote.gifs.map((g) => ({ key: g.link, name: g.name, link: g.link, width: g.width, height: g.height, remote: g }));
  }
  const time = (g: Gif) => g.favoritedAt ?? g.addedAt;
  return [...library.values()]
    .filter((g) => matches(g, queries[tab]))
    .sort((a, b) => time(b) - time(a))
    .map((g) => ({ key: g.id, name: g.name, link: g.link || g.src, width: g.width, height: g.height, gif: g }));
}

function refresh(): void {
  tiles = currentTiles();
  relayout();
  updateStatus();
}

function relayout(): void {
  layout = new Masonry(tiles, Math.max(200, grid.clientWidth));
  grid.style.height = `${layout.height}px`;
  paint();
}

function paint(): void {
  const top = scroller.scrollTop;
  const wanted = new Set<string>();
  for (const box of layout.visible(top - 300, top + scroller.clientHeight + 300)) {
    const tile = tiles[box.index]!;
    wanted.add(tile.key);
    let m = mounted.get(tile.key);
    if (m && signature(m.tile) !== signature(tile)) {
      unmount(tile.key);
      m = undefined;
    }
    if (!m) {
      const el = createTile(tile);
      // Wait a moment so that flinging through thousands of GIFs doesn't load every one.
      const timer = window.setTimeout(() => loadMedia(el, tile), 90);
      m = { el, tile, timer };
      mounted.set(tile.key, m);
      grid.append(el);
    }
    m.tile = tile;
    syncStar(m.el, tile);
    m.el.style.cssText = `transform:translate(${box.x}px,${box.y}px);width:${box.w}px;height:${box.h}px`;
  }
  for (const key of mounted.keys()) if (!wanted.has(key)) unmount(key);
}

const signature = (t: Tile) =>
  JSON.stringify([t.name, t.gif?.file, t.gif?.error, t.link]);

function unmount(key: string): void {
  const m = mounted.get(key);
  if (!m) return;
  clearTimeout(m.timer);
  const media = m.el.querySelector<HTMLImageElement | HTMLVideoElement>("img,video");
  if (media) {
    media.removeAttribute("src"); // stop downloads and free decoded frames
    if (media instanceof HTMLVideoElement) media.load();
  }
  m.el.remove();
  mounted.delete(key);
}

const favoriteByLink = new Map<string, Gif>();
const isFavorite = (t: Tile) => (t.gif ? t.gif.favorite || t.gif.backup : favoriteByLink.has(t.link));

function createTile(tile: Tile): HTMLElement {
  const el = document.createElement("div");
  el.className = "tile";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.setAttribute("aria-label", tile.name);
  el.title = tile.name;
  el.dataset.key = tile.key;
  el.draggable = !!tile.gif?.file;
  if (tile.gif && !tile.gif.file) {
    const note = document.createElement("span");
    note.className = "note";
    note.textContent = tile.gif.error ? `${tile.name}\n${tile.gif.error}` : "Downloading…";
    el.append(note);
  }
  return el;
}

/** Updates the star in place, so starring doesn't reload the GIF. */
function syncStar(el: HTMLElement, tile: Tile): void {
  let heart = el.querySelector<HTMLButtonElement>(".heart");
  if (tile.gif?.backup) {
    heart?.remove(); // always kept, so there is nothing to star
    return;
  }
  const on = String(isFavorite(tile));
  if (heart?.getAttribute("aria-pressed") === on) return;
  const changed = !!heart;
  if (!heart) {
    heart = document.createElement("button");
    heart.className = "heart";
    el.append(heart);
  }
  heart.setAttribute("aria-pressed", on);
  heart.title = on === "true" ? "Remove from favorites" : "Add to favorites";
  heart.setAttribute("aria-label", heart.title);
  heart.textContent = on === "true" ? "★" : "☆";
  heart.classList.toggle("pop", changed && on === "true");
}

function loadMedia(el: HTMLElement, tile: Tile): void {
  const { gif } = tile;
  if (gif && !gif.file) return;
  const src = gif ? `gif://library/${gif.id}?v=${gif.mtime ?? 0}` : tile.remote!.preview;
  if (gif && /\.(mp4|webm)$/i.test(gif.file!)) {
    const video = document.createElement("video");
    Object.assign(video, { muted: true, loop: true, autoplay: true, playsInline: true, disablePictureInPicture: true });
    video.onloadedmetadata = () => learnSize(gif, video.videoWidth, video.videoHeight);
    video.src = src;
    el.prepend(video);
  } else {
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.onload = () => {
      if (gif) learnSize(gif, img.naturalWidth, img.naturalHeight);
    };
    img.src = src;
    el.prepend(img);
  }
}

function learnSize(gif: Gif, w: number, h: number): void {
  if (!gif.width || !gif.height) api.setSize(gif.id, w, h);
}

// ---------- Klipy ----------

const remote = { gifs: [] as RemoteGif[], page: 0, hasNext: false, loading: false, error: "", run: 0 };

async function runSearch(more = false): Promise<void> {
  if (more && (remote.loading || !remote.hasNext)) return;
  const run = ++remote.run;
  if (!more) Object.assign(remote, { gifs: [], page: 0, hasNext: false });
  Object.assign(remote, { loading: true, error: "" });
  if (tab === "search") refresh();
  try {
    if (!settings.klipyKey) return;
    const page = await api.search(queries.search, remote.page + 1);
    if (run !== remote.run) return; // a newer search replaced this one
    const seen = new Set(remote.gifs.map((g) => g.link));
    remote.gifs.push(...page.gifs.filter((g) => !seen.has(g.link)));
    remote.page++;
    remote.hasNext = page.hasNext;
  } catch (e) {
    if (run === remote.run) {
      remote.error = (e as Error).message;
      remote.hasNext = false;
    }
  } finally {
    if (run === remote.run) {
      remote.loading = false;
      if (tab === "search") {
        refresh();
        maybeLoadMore();
      }
    }
  }
}

function maybeLoadMore(): void {
  if (tab === "search" && scroller.scrollTop + scroller.clientHeight > layout.height - 500) void runSearch(true);
}

// ---------- chrome ----------

function updateStatus(): void {
  const text = emptyText();
  empty.hidden = !text;
  empty.replaceChildren();
  if (text) {
    const p = document.createElement("p");
    p.textContent = text[0];
    empty.append(p);
    if (text[1]) {
      const b = document.createElement("button");
      b.className = "primary";
      b.dataset.act = text[2]!;
      b.textContent = text[1];
      empty.append(b);
    }
  }
  const failed = tiles.filter((t) => t.gif?.error).length;
  const n = tiles.length;
  let status = tab === "search" ? "" : `${n.toLocaleString()} GIF${n === 1 ? "" : "s"}`;
  if (failed) status += `, ${failed.toLocaleString()} failed`;
  if (pending) status += `${status ? " · " : ""}${pending.toLocaleString()} left to download`;
  $("#status").textContent = status;
  $("#retry").hidden = !failed;
  $("#klipy").hidden = tab !== "search";
}

function emptyText(): [string, string?, string?] | null {
  if (tiles.length) return null;
  if (tab === "search") {
    if (!settings.klipyKey) return ["GIF search needs a free Klipy key.", "Open settings", "settings"];
    if (remote.loading) return ["Searching…"];
    return [remote.error || "No GIFs found."];
  }
  if (queries[tab]) return ["Nothing matches that search."];
  return ["No GIFs yet. Your Discord backups and the GIFs you star in GIF search show up here.", "Back up from Discord", "import"];
}

function selectTab(next: Tab): void {
  tab = next;
  for (const b of document.querySelectorAll<HTMLElement>("[data-tab]")) {
    b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  }
  query.value = queries[tab];
  query.placeholder = { library: "Search Backups & Favorites", search: "Search KLIPY" }[tab];
  scroller.scrollTop = 0;
  refresh();
  if (tab === "search" && !remote.gifs.length && !remote.loading) void runSearch();
  query.focus();
}

let toastTimer = 0;
function toast(text: string, ms = 2500): void {
  toastBox.textContent = text;
  // Re-opening puts it above any dialog opened since.
  if (toastBox.matches(":popover-open")) toastBox.hidePopover();
  toastBox.showPopover();
  toastBox.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastBox.classList.remove("on"), ms);
}

/** Run an action, showing any failure. */
function attempt(work: Promise<unknown>): void {
  work.catch((e: Error) => toast(e.message, 4000));
}

function copy(tile: Tile): void {
  if (!tile.link) return toast("This file has no link. Drag it into Discord instead.", 3500);
  attempt(api.copy(tile.link).then(() => toast("Link copied")));
}

function toggleFavorite(tile: Tile): void {
  const saved = tile.gif ?? favoriteByLink.get(tile.link);
  if (saved?.backup) return toast("Already in your backups");
  const adding = !saved?.favorite;
  const work = saved ? api.setFavorite(saved.id, adding) : api.addFavorite(tile.remote!);
  attempt(work.then(() => toast(adding ? "Added to favorites" : "Removed from favorites")));
}

function openMenu(tile: Tile, x: number, y: number): void {
  const { gif } = tile;
  const items: [string, () => void][] = [];
  if (tile.link) items.push(["Copy link", () => copy(tile)]);
  if (!gif?.backup) items.push([isFavorite(tile) ? "Remove from favorites" : "Add to favorites", () => toggleFavorite(tile)]);
  if (gif) {
    items.push(["Rename or tag", () => openEdit(gif)]);
    if (gif.file) items.push(["Show in folder", () => attempt(api.showInFolder(gif.id))]);
    if (gif.backup) items.push(["Remove from backups", () => attempt(api.removeBackup(gif.id))]);
  }
  menu.replaceChildren(...items.map(([label, run]) => {
    const b = document.createElement("button");
    b.setAttribute("role", "menuitem");
    b.textContent = label;
    b.onclick = () => {
      menu.hidden = true;
      run();
    };
    return b;
  }));
  menu.hidden = false;
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  menu.querySelector("button")!.focus();
}

function openEdit(gif: Gif): void {
  const name = $<HTMLInputElement>("#e-name"), tags = $<HTMLInputElement>("#e-tags");
  name.value = gif.name;
  tags.value = gif.tags.join(", ");
  dialogs.edit.returnValue = "";
  dialogs.edit.onclose = () => {
    if (dialogs.edit.returnValue === "save") attempt(api.edit(gif.id, name.value, tags.value.split(",")));
  };
  dialogs.edit.showModal();
  name.select();
}

function openPanel(name: "import" | "settings"): void {
  for (const d of Object.values(dialogs)) if (d.open) d.close();
  $("#import-error").textContent = "";
  if (name === "settings") fillSettings();
  dialogs[name].showModal();
}

function fillSettings(): void {
  $<HTMLSelectElement>("#s-theme").value = settings.theme;
  $<HTMLInputElement>("#s-key").value = settings.klipyKey;
  $<HTMLInputElement>("#s-gif").checked = settings.preferGif;
  $<HTMLInputElement>("#s-close").checked = settings.closeAfterCopy;
  $<HTMLInputElement>("#s-auto").checked = settings.autostart;
  $<HTMLInputElement>("#s-check").checked = settings.autoCheck;
  showFolder();
}

let converting = false;

function showFolder(): void {
  if (!pending) converting = false;
  let n = 0;
  for (const g of library.values()) if (convertible(g, settings.preferGif)) n++;
  const button = $<HTMLButtonElement>("#convert");
  $("#convert-box").hidden = !n;
  button.disabled = converting;
  const [now, wanted] = settings.preferGif ? [".mp4", ".gif"] : [".gif", ".mp4"];
  const count = n.toLocaleString();
  $("#convert-text").textContent = n === 1 ? `1 Tenor GIF is currently saved as ${now}.` : `${count} Tenor GIFs are currently saved as ${now}.`;
  button.textContent = converting ? `Converting… ${count} left` : `Change ${n === 1 ? "it" : "them"} to ${wanted}`;
  let bytes = 0;
  for (const g of library.values()) if (g.file) bytes += g.bytes ?? 0;
  const size = bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
  $("#s-folder").textContent = `Folder: ${settings.libraryDir} (${size})`;
}

// ---------- updates ----------

const updateButton = $<HTMLButtonElement>("#update");
let update: Update | null = null;
let version = "";
let mustQuit = false;
let updateBusy = "";

function showUpdate(): void {
  updateButton.disabled = !!updateBusy;
  updateButton.classList.toggle("primary", !!update);
  updateButton.textContent =
    updateBusy || (mustQuit ? "Quit to finish"
      : !update ? "Check for updates"
      : update.how === "page" ? `Download ${update.version}` : `Update to ${update.version}`);
  $("#s-version").textContent = mustQuit ? "Updated. Quit, then open the app again." : `Version ${version}`;
  const gear = $("[data-act=settings]");
  gear.classList.toggle("dot", !!update);
  gear.title = mustQuit ? "Quit and reopen to finish updating" : update ? `Settings (version ${update.version} is available)` : "Settings";
  gear.setAttribute("aria-label", gear.title);
}

async function runUpdate(): Promise<void> {
  if (mustQuit) return api.quit();
  const before = update;
  try {
    if (before?.how !== "install") {
      // Also when only a page was offered: a new release's files can take a few minutes to appear.
      updateBusy = "Checking…";
      showUpdate();
      update = await api.checkUpdate();
      if (!update) toast("You have the latest version");
      else if (before && update.how === "page") await api.installUpdate();
    } else {
      updateBusy = "Downloading…";
      showUpdate();
      mustQuit = await api.installUpdate();
    }
  } finally {
    updateBusy = "";
    showUpdate();
  }
}

api.onUpdateProgress((percent) => {
  updateBusy = `Downloading… ${percent}%`;
  showUpdate();
});

const actions: Record<string, () => void> = {
  hide: () => api.hide(),
  update: () => attempt(runUpdate()),
  import: () => openPanel("import"),
  settings: () => openPanel("settings"),
  folder: () => attempt(api.openFolder()),
  pin: () => attempt(api.setPinned(!pinned)),
  signup: () => attempt(api.openKlipySignup()),
  choose: () => attempt(api.chooseFolder()),
  forget: () => attempt(api.forgetDiscord().then(() => toast("Logged out of Discord"))),
  connect: () => {
    dialogs.import.close();
    attempt(api.connectDiscord());
  },
  convert: () => attempt(api.convertSaved().then((n) => {
    converting = true;
    showFolder();
    toast(`Converting ${n.toLocaleString()} in the background`);
  })),
  paste: () => {
    const box = $<HTMLTextAreaElement>("#paste");
    api.importText(box.value).then(
      ({ found, added }) => {
        box.value = "";
        dialogs.import.close();
        selectTab("library");
        toast(`Found ${found.toLocaleString()}, ${added.toLocaleString()} new`);
      },
      (e: Error) => ($("#import-error").textContent = e.message),
    );
  },
};

// ---------- events ----------

const tileAt = (e: Event) => {
  const key = (e.target as HTMLElement).closest<HTMLElement>(".tile")?.dataset.key;
  return key ? mounted.get(key)?.tile : undefined;
};

document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (!menu.contains(target)) menu.hidden = true;
  const act = target.closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act) return actions[act]?.();
  const next = target.closest<HTMLElement>("[data-tab]")?.dataset.tab;
  if (next) selectTab(next as Tab);
});
grid.addEventListener("click", (e) => {
  const tile = tileAt(e);
  if (!tile) return;
  if ((e.target as HTMLElement).closest(".heart")) toggleFavorite(tile);
  else copy(tile);
});
grid.addEventListener("keydown", (e) => {
  const tile = tileAt(e);
  if (tile && e.key === "Enter" && !(e.target as HTMLElement).closest(".heart")) copy(tile);
});
grid.addEventListener("contextmenu", (e) => {
  const tile = tileAt(e);
  if (!tile) return;
  e.preventDefault();
  openMenu(tile, e.clientX, e.clientY);
});
grid.addEventListener("dragstart", (e) => {
  e.preventDefault(); // replaced by a native file drag, which other apps accept
  const gif = tileAt(e)?.gif;
  if (gif?.file) api.startDrag(gif.id);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
  if (!menu.hidden) menu.hidden = true;
  else api.hide();
});

let typing = 0;
query.addEventListener("input", () => {
  queries[tab] = query.value;
  scroller.scrollTop = 0;
  clearTimeout(typing);
  if (tab === "search") typing = window.setTimeout(() => void runSearch(), 350);
  else refresh();
});

let frame = 0;
scroller.addEventListener("scroll", () => {
  menu.hidden = true;
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    paint();
    maybeLoadMore();
  });
});
new ResizeObserver(relayout).observe(scroller);

// Animations keep decoding in a hidden window, so drop them while in the tray.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) for (const key of [...mounted.keys()]) unmount(key);
  else relayout();
});

$("#retry").onclick = () => attempt(api.retryFailed());
const bind = (id: string, key: keyof Settings) => {
  const el = $<HTMLInputElement>(id);
  el.addEventListener("change", () => attempt(api.setSettings({ [key]: el.type === "checkbox" ? el.checked : el.value })));
};
bind("#s-theme", "theme");
bind("#s-key", "klipyKey");
bind("#s-gif", "preferGif");
bind("#s-close", "closeAfterCopy");
bind("#s-auto", "autostart");
bind("#s-check", "autoCheck");
for (const [value, label] of Object.entries(THEMES)) $<HTMLSelectElement>("#s-theme").add(new Option(label, value));

// ---------- state ----------

function apply(s: State): void {
  if (s.gifs) library.clear();
  for (const g of s.gifs ?? s.set ?? []) library.set(g.id, g);
  for (const id of s.removed ?? []) library.delete(id);
  const keyChanged = settings && settings.klipyKey !== s.settings.klipyKey;
  ({ settings, pending, pinned, version, update } = s);
  showUpdate();

  if (s.gifs || s.set?.length || s.removed?.length) {
    favoriteByLink.clear();
    for (const g of library.values()) {
      if ((g.favorite || g.backup) && g.link) favoriteByLink.set(g.link, g);
    }
  }
  document.documentElement.dataset.theme = settings.theme satisfies Theme;
  $("[data-act=pin]").setAttribute("aria-pressed", String(pinned));
  if (dialogs.settings.open) showFolder();
  refresh();
  if (keyChanged) void runSearch();
}

api.onState(apply);
api.onMessage((text) => toast(text, 4000));
api.onOpenPanel(openPanel);
void api.getState().then((s) => {
  apply(s);
  selectTab("library");
});
