import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImportedGif } from "./discord.ts";
import { candidates, convertible, DEAD, download, gifSize, MEDIA_TYPES, nameFromLink, safeFileStem, tenorAs } from "./media.ts";
import type { Gif, ImportResult, RemoteGif } from "./shared.ts";

const INDEX = "library.json";
const FOLDERS = ["Backups", "Favorites"] as const;
const PARALLEL = 4;
/** Extra downloads allowed for GIFs just starred, so a busy backup never holds them up. */
const EXTRA = 2;
const SAVE_EVERY = 2000;

interface Options {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  trash: (file: string) => Promise<void>;
  preferGif: () => boolean;
  onChange: () => void;
  /** Something worth telling the user that no single request is waiting on. */
  onMessage?: (message: string) => void;
  retryDelay?: number;
}

export interface Changes {
  set: Gif[];
  removed: string[];
}

/**
 * A folder of GIF files plus library.json, which remembers links, names and tags.
 *
 * Built for tens of thousands of entries: lookups are indexed, index saves are batched, and
 * takeChanges() hands the UI only what changed.
 */
export class Library {
  private byId = new Map<string, Gif>();
  private byLink = new Map<string, Gif>();
  private byFile = new Map<string, Gif>(); // keyed lowercase: Windows ignores case
  private suffix = new Map<string, number>(); // where to resume numbering "image0 (2)", "image0 (3)"...
  private changedIds = new Set<string>();
  private saveTimer: NodeJS.Timeout | undefined;
  readonly dir: string;
  private opts: Options;
  private queue = new Set<Gif>();
  private converting = new Map<Gif, "gif" | "mp4">();
  private notConverted = 0;
  private active = 0;
  private closed = false;
  private idle: (() => void)[] = [];

  constructor(dir: string, opts: Options) {
    this.dir = dir;
    this.opts = opts;
    for (const f of FOLDERS) fs.mkdirSync(path.join(dir, f), { recursive: true });
    this.load();
    this.scan();
    this.enqueue(newestFirst(this.gifs.filter((g) => !g.file && !g.error)));
  }

  get gifs(): Gif[] {
    return [...this.byId.values()];
  }

  /** Everything touched since the last call. */
  takeChanges(): Changes {
    const out: Changes = { set: [], removed: [] };
    for (const id of this.changedIds) {
      const gif = this.byId.get(id);
      if (gif) out.set.push(gif);
      else out.removed.push(id);
    }
    this.changedIds.clear();
    return out;
  }

  get pending(): number {
    return this.queue.size + this.active;
  }

  get(id: string): Gif | undefined {
    return this.byId.get(id);
  }

  absolute(gif: Gif): string | null {
    return gif.file ? path.join(this.dir, gif.file) : null;
  }

  /** Stop starting downloads. Unfinished ones resume next time this folder is opened. */
  close(): void {
    this.closed = true;
    this.queue.clear();
    this.save();
  }

  whenIdle(): Promise<void> {
    return this.pending ? new Promise((r) => this.idle.push(r)) : Promise.resolve();
  }

  /** Adds to backups. Never removes anything, so unfavoriting in Discord is safe. */
  importBackups(items: ImportedGif[]): ImportResult {
    const todo: Gif[] = [];
    let added = 0;
    let time = Date.now() - items.length; // one apart, to keep their order, but never in the future
    for (const item of [...items].sort((a, b) => a.order - b.order)) {
      let gif = this.byLink.get(item.link);
      if (!gif) {
        gif = this.create({ ...item, name: nameFromLink(item.link) }, time++);
      }
      if (!gif.backup) {
        gif.backup = true;
        added++;
      }
      gif.tags = [...new Set([...gif.tags, ...item.tags])];
      if (!gif.file && !this.queue.has(gif)) {
        gif.src = item.src; // Discord links expire; the new copy may be fresher
        todo.push(gif);
      }
      this.touch(gif);
    }
    // Newest favorites first
    this.enqueue(todo.reverse());
    return { found: items.length, added };
  }

  addFavorite(remote: RemoteGif): void {
    let gif = this.byLink.get(remote.link);
    gif ??= this.create({ ...remote, src: remote.link }, Date.now());
    gif.favorite = true;
    gif.favoritedAt = Date.now();
    if (!gif.file) this.fetchNow(gif);
    this.touch(gif);
  }

  async setFavorite(id: string, on: boolean): Promise<void> {
    const gif = this.get(id);
    if (!gif) return;
    if (!on && !gif.backup) return this.delete(gif);
    gif.favorite = on;
    gif.favoritedAt = on ? Date.now() : undefined;
    this.touch(gif);
  }

  async removeBackup(id: string): Promise<void> {
    const gif = this.get(id);
    if (!gif) return;
    if (!gif.favorite) return this.delete(gif);
    gif.backup = false;
    this.touch(gif);
  }

  /** Renames the file too, so the folder stays searchable outside the app. */
  edit(id: string, name: string, tags: string[]): void {
    const gif = this.get(id);
    if (!gif) return;
    name = name.trim();
    if (name && name !== gif.name) {
      const old = this.absolute(gif);
      if (old && fs.existsSync(old)) {
        const next = this.freePath(path.posix.dirname(gif.file!), name, path.extname(old).slice(1), gif.file!);
        fs.renameSync(old, path.join(this.dir, next));
        this.setFile(gif, next);
      }
      gif.name = name;
    }
    gif.tags = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
    this.touch(gif);
  }

  setSize(id: string, width: number, height: number): void {
    const gif = this.get(id);
    if (!gif || (gif.width === width && gif.height === height)) return;
    gif.width = width;
    gif.height = height;
    this.touch(gif);
  }

  retryFailed(): void {
    const failed = newestFirst(this.gifs.filter((g) => g.error && !g.file && (g.src || g.link)));
    for (const g of failed) delete g.error;
    this.enqueue(failed);
  }

  /** Swap saved Tenor GIFs for the preferred file type. Each original stays until its replacement is saved. */
  convertSaved(): number {
    const preferGif = this.opts.preferGif();
    const todo = newestFirst(this.gifs.filter((g) => convertible(g, preferGif) && !this.converting.has(g)));
    for (const g of todo) this.converting.set(g, preferGif ? "gif" : "mp4");
    this.enqueue(todo);
    return todo.length;
  }

  private async convertOne(gif: Gif, type: "gif" | "mp4"): Promise<void> {
    try {
      const { data, ext } = await download([tenorAs(gif.src, type)!], this.opts.fetch, this.opts.retryDelay);
      if (this.closed || this.byId.get(gif.id) !== gif || !gif.file) return;
      if (ext !== type) throw new Error("Wrong type");
      const old = gif.file;
      const next = this.freePath(path.posix.dirname(old), path.posix.parse(old).name, ext);
      this.write(next, data);
      this.setFile(gif, next);
      fs.rmSync(path.join(this.dir, old), { force: true });
    } catch (e) {
      this.notConverted++;
      if ((e as Error).message === DEAD) gif.oneType = true;
    } finally {
      this.converting.delete(gif);
      if (!this.converting.size && !this.closed) {
        const n = this.notConverted;
        this.notConverted = 0;
        this.opts.onMessage?.(n ? `${n.toLocaleString()} couldn't be converted, so they stay as they are` : "All converted");
      }
    }
  }

  private write(file: string, data: Buffer): void {
    const target = path.join(this.dir, file);
    fs.writeFileSync(`${target}.part`, data);
    fs.renameSync(`${target}.part`, target);
  }

  /** Pick up files the user added, renamed or deleted in the folder. */
  scan(): void {
    const found = new Map<string, string>(); // lowercase -> real path
    for (const folder of FOLDERS) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(this.dir, folder), { withFileTypes: true });
      } catch {
        return; // folder unavailable (unplugged drive?): don't mistake that for deletions
      }
      for (const e of entries) {
        const file = `${folder}/${e.name}`;
        if (e.isFile() && extension(file) in MEDIA_TYPES) found.set(file.toLowerCase(), file);
      }
    }
    const missing = [...this.byFile].filter(([key]) => !found.has(key)).map(([, g]) => g);
    const unknown = [...found].filter(([key]) => !this.byFile.has(key)).map(([, file]) => file);

    // Renaming keeps size and modification time, so files needn't be read to be recognised.
    const renamed = new Map(missing.map((g) => [`${g.bytes}:${g.mtime}`, g]));
    // Files saved just before a crash, whose index entry still says "not downloaded".
    const unfinished = new Map<string, Gif>();
    if (unknown.length) {
      for (const g of this.byId.values()) if (!g.file) unfinished.set(safeFileStem(g.name).toLowerCase(), g);
    }
    for (const file of unknown) {
      const name = path.posix.parse(file).name;
      const stat = fs.statSync(path.join(this.dir, file), { throwIfNoEntry: false });
      if (!stat?.size) continue;
      const print = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      let gif = renamed.get(print);
      if (gif) {
        renamed.delete(print);
        missing.splice(missing.indexOf(gif), 1);
        gif.name = name;
      } else if ((gif = unfinished.get(name.toLowerCase()))) {
        unfinished.delete(name.toLowerCase());
        this.queue.delete(gif);
        delete gif.error;
      } else {
        const [width, height] = this.readSize(file) ?? [0, 0];
        gif = this.create({ link: "", src: "", name, tags: [], width, height }, Math.floor(stat.mtimeMs));
        gif.backup = file.startsWith("Backups/");
        gif.favorite = !gif.backup;
        if (gif.favorite) gif.favoritedAt = gif.addedAt;
      }
      this.setFile(gif, file, stat);
      this.touch(gif);
    }
    for (const gif of missing) {
      if (gif.link || gif.src) {
        this.setFile(gif, null);
        gif.error = "File was deleted";
        this.touch(gif);
      } else this.forget(gif); // hand-added file: nothing left to restore it from
    }
  }

  private readSize(file: string): [number, number] | null {
    const head = Buffer.alloc(32);
    const fd = fs.openSync(path.join(this.dir, file), "r");
    try {
      fs.readSync(fd, head, 0, 32, 0);
    } finally {
      fs.closeSync(fd);
    }
    return gifSize(head, extension(file));
  }

  private setFile(gif: Gif, file: string | null, stat?: fs.Stats): void {
    if (gif.file && this.byFile.get(gif.file.toLowerCase()) === gif) this.byFile.delete(gif.file.toLowerCase());
    gif.file = file;
    if (!file) return;
    this.byFile.set(file.toLowerCase(), gif);
    stat ??= fs.statSync(path.join(this.dir, file));
    gif.bytes = stat.size;
    gif.mtime = Math.floor(stat.mtimeMs);
  }

  private index(gif: Gif): void {
    this.byId.set(gif.id, gif);
    if (gif.link) this.byLink.set(gif.link, gif);
    if (gif.file) this.byFile.set(gif.file.toLowerCase(), gif);
  }

  private forget(gif: Gif): void {
    this.byId.delete(gif.id);
    if (this.byLink.get(gif.link) === gif) this.byLink.delete(gif.link);
    if (gif.file && this.byFile.get(gif.file.toLowerCase()) === gif) this.byFile.delete(gif.file.toLowerCase());
    this.queue.delete(gif);
    this.converting.delete(gif);
    this.touch(gif);
  }

  private create(g: Pick<Gif, "link" | "src" | "name" | "tags" | "width" | "height">, addedAt: number): Gif {
    const gif: Gif = {
      id: randomUUID(), link: g.link, src: g.src, name: g.name, tags: [...g.tags], file: null,
      width: g.width, height: g.height, addedAt, backup: false, favorite: false,
    };
    this.index(gif);
    return gif;
  }

  private async delete(gif: Gif): Promise<void> {
    const file = this.absolute(gif);
    if (file && fs.existsSync(file)) await this.opts.trash(file);
    this.forget(gif);
  }

  private enqueue(gifs: Gif[]): void {
    for (const g of gifs) {
      delete g.error;
      this.queue.add(g);
      this.touch(g);
    }
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.active < PARALLEL && this.queue.size) {
      const [gif] = this.queue as Iterable<Gif> as [Gif];
      this.start(gif);
    }
  }

  /** Skip the queue: this is a GIF the user just picked and is looking at. */
  private fetchNow(gif: Gif): void {
    delete gif.error;
    if (this.active < PARALLEL + EXTRA) this.start(gif);
    else this.queue = new Set([gif, ...this.queue]);
  }

  private start(gif: Gif): void {
    this.queue.delete(gif);
    this.active++;
    const type = this.converting.get(gif);
    void (type ? this.convertOne(gif, type) : this.fetchOne(gif)).finally(() => {
      this.active--;
      this.pump();
      this.touch(gif);
      if (!this.pending) this.idle.splice(0).forEach((r) => r());
    });
  }

  private async fetchOne(gif: Gif): Promise<void> {
    try {
      const { data, ext } = await download(
        candidates(gif.src, gif.link, this.opts.preferGif()), this.opts.fetch, this.opts.retryDelay,
      );
      if (this.closed || this.byId.get(gif.id) !== gif || gif.file) return;
      const file = this.freePath(gif.backup ? "Backups" : "Favorites", gif.name, ext);
      this.write(file, data);
      const size = gifSize(data, ext);
      if (size) [gif.width, gif.height] = size;
      this.setFile(gif, file);
      delete gif.error;
    } catch (e) {
      if (!gif.file) gif.error = e instanceof Error ? e.message : String(e);
    }
  }

  /** `own` is the file being renamed, which may be overwritten by itself. */
  private freePath(folder: string, name: string, ext: string, own?: string): string {
    const stem = safeFileStem(name);
    const hint = `${folder}/${stem}.${ext}`.toLowerCase();
    for (let i = own ? 1 : this.suffix.get(hint) ?? 1; ; i++) {
      const file = `${folder}/${stem}${i > 1 ? ` (${i})` : ""}.${ext}`;
      if (file.toLowerCase() === own?.toLowerCase()) return file;
      if (!this.byFile.has(file.toLowerCase()) && !fs.existsSync(path.join(this.dir, file))) {
        this.suffix.set(hint, i);
        return file;
      }
    }
  }

  private load(): void {
    const file = path.join(this.dir, INDEX);
    if (!fs.existsSync(file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as { gifs: Gif[] };
      if (!Array.isArray(data.gifs)) throw new Error("no gifs");
      for (const g of data.gifs) {
        // Never follow a path out of the library folder, even from an index someone else made.
        if (g.file && !/^(Backups|Favorites)\/[^/\\]+$/.test(g.file)) g.file = null;
      }
      for (const g of data.gifs) this.index(g);
    } catch {
      // Keep the damaged index for recovery; scan() re-adds the files themselves.
      fs.renameSync(file, `${file}.damaged-${Date.now()}`);
    }
  }

  private touch(gif: Gif): void {
    if (this.closed) return;
    this.changedIds.add(gif.id);
    this.saveTimer ??= setTimeout(() => this.save(), SAVE_EVERY);
    this.opts.onChange();
  }

  /** Write pending index changes now. */
  save(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const file = path.join(this.dir, INDEX);
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, gifs: this.gifs }));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.opts.onMessage?.(`Couldn't save the library: ${(e as Error).message}`);
      if (!this.closed) this.saveTimer = setTimeout(() => this.save(), SAVE_EVERY * 5);
    }
  }
}

/** The order the grid shows them in, so what's on screen first arrives first. */
const newestFirst = (gifs: Gif[]) =>
  gifs.sort((a, b) => (b.favoritedAt ?? b.addedAt) - (a.favoritedAt ?? a.addedAt));

const extension = (file: string) => path.extname(file).slice(1).toLowerCase().replace("jpeg", "jpg");
