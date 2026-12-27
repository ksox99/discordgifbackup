export interface Gif {
  id: string;
  /** What gets copied to the clipboard. Empty for files dropped in by hand. */
  link: string;
  /** Media URL the file is downloaded from. */
  src: string;
  name: string;
  tags: string[];
  /** Path relative to the library folder, "/"-separated. Null until downloaded. */
  file: string | null;
  /** Tenor doesn't have this one in another file type, so don't offer to convert it. */
  oneType?: boolean;
  /** Size and modification time, used to recognise files renamed outside the app. */
  bytes?: number;
  mtime?: number;
  width: number;
  height: number;
  addedAt: number;
  favoritedAt?: number;
  backup: boolean;
  favorite: boolean;
  error?: string;
}

/** A GIF that is not in the library (a search result). */
export interface RemoteGif {
  link: string;
  preview: string;
  name: string;
  tags: string[];
  width: number;
  height: number;
}

export interface SearchPage {
  gifs: RemoteGif[];
  hasNext: boolean;
}

export const THEMES = {
  discord: "Discord",
  win98: "Windows 98", "win98-dark": "Windows 98 (dark)",
  win7: "Windows 7 Aero", "win7-dark": "Windows 7 Aero (dark)",
  dos: "MS-DOS",
} as const;
export type Theme = keyof typeof THEMES;

export interface Settings {
  theme: Theme;
  klipyKey: string;
  preferGif: boolean;
  closeAfterCopy: boolean;
  autostart: boolean;
  /** Look for updates at startup and daily. */
  autoCheck: boolean;
  libraryDir: string;
  width: number;
  height: number;
  /** Where the user put the window. Null: keep it by the tray. */
  position: { x: number; y: number } | null;
}

export interface State {
  /** The whole library. Only sent at startup and when switching folders. */
  gifs?: Gif[];
  /** Otherwise, just the differences. */
  set?: Gif[];
  removed?: string[];
  /** Downloads still to do. */
  pending: number;
  settings: Settings;
  pinned: boolean;
  version: string;
  /** A newer version, once one has been found. */
  update: Update | null;
}

export interface ImportResult {
  found: number;
  added: number;
}

/** "install": can replace itself. "page": opens the download page instead. */
export interface Update {
  version: string;
  how: "install" | "page";
}

export interface Api {
  checkUpdate(): Promise<Update | null>;
  /** Resolves to true when the app must be quit and reopened by hand to finish. */
  installUpdate(): Promise<boolean>;
  onUpdateProgress(cb: (percent: number) => void): void;
  quit(): Promise<void>;
  getState(): Promise<State>;
  onState(cb: (s: State) => void): void;
  onMessage(cb: (text: string) => void): void;
  onOpenPanel(cb: (panel: "import" | "settings") => void): void;
  importText(text: string): Promise<ImportResult>;
  connectDiscord(): Promise<void>;
  forgetDiscord(): Promise<void>;
  retryFailed(): Promise<void>;
  /** Resolves to how many will be converted. */
  convertSaved(): Promise<number>;
  addFavorite(gif: RemoteGif): Promise<void>;
  setFavorite(id: string, on: boolean): Promise<void>;
  removeBackup(id: string): Promise<void>;
  edit(id: string, name: string, tags: string[]): Promise<void>;
  setSize(id: string, width: number, height: number): void;
  copy(text: string): Promise<void>;
  startDrag(id: string): void;
  showInFolder(id: string): Promise<void>;
  openFolder(): Promise<void>;
  chooseFolder(): Promise<void>;
  search(query: string, page: number): Promise<SearchPage>;
  setSettings(patch: Partial<Settings>): Promise<void>;
  setPinned(on: boolean): Promise<void>;
  openKlipySignup(): Promise<void>;
  hide(): void;
}

/** Every whitespace-separated keyword must appear somewhere in the name, tags, filename or link. */
export function matches(gif: { name: string; tags: string[]; link: string; file?: string | null }, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  let haystack = haystacks.get(gif);
  if (haystack === undefined) {
    let link = "";
    try {
      link = decodeURIComponent(new URL(gif.link).pathname);
    } catch {
      // no link, or not a URL
    }
    const file = (gif.file ?? "").replace(/^[^/]*\//, ""); // or "backups" would match everything
    haystack = fold([gif.name, ...gif.tags, file, link].join(" "));
    haystacks.set(gif, haystack);
  }
  return words.every((w) => haystack.includes(w));
}

/** Search text per entry, so typing stays instant with a huge library. Changed entries arrive as new objects. */
const haystacks = new WeakMap<object, string>();

function fold(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}
