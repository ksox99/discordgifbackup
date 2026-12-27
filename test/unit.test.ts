import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { decodeFavorites, parseImport } from "../src/discord.ts";
import { searchKlipy } from "../src/klipy.ts";
import { Library } from "../src/library.ts";
import { candidates, download, nameFromLink, safeFileStem, sniff, tenorAs } from "../src/media.ts";
import { Masonry } from "../src/renderer/masonry.ts";
import { matches } from "../src/shared.ts";
import { downloadUpdate, findUpdate, isNewer } from "../src/update.ts";
import { FrecencyUserSettings } from "discord-protos";

const gifBytes = (n = 0) => {
  const b = Buffer.alloc(50 + n, 1);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(200, 6);
  b.writeUInt16LE(100, 8);
  return b;
};

function encode(gifs: Record<string, object>, categories: object[] = []): string {
  const msg = FrecencyUserSettings.create({
    favoriteGifs: { gifs, categories, hideTooltip: true },
    favoriteEmojis: { emojis: ["x"] },
  } as never);
  return Buffer.from(FrecencyUserSettings.toBinary(msg)).toString("base64");
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gifs-"));

function open(dir: string, fetch: (url: string) => Promise<Response>) {
  const trashed: string[] = [];
  const lib = new Library(dir, {
    fetch, preferGif: () => true, onChange: () => {}, retryDelay: 1,
    trash: async (f) => {
      trashed.push(f);
      fs.rmSync(f);
    },
  });
  return { lib, trashed };
}
const serve = async (url: string) => new Response(gifBytes(url.length));

test("decodes what Discord's own schema encodes", () => {
  const settings = encode(
    { "https://tenor.com/view/happy-cat-gif-123": { format: 2, src: "https://media.tenor.com/abcAAAPo/happy-cat.mp4", width: 498, height: 280, order: 300, categoryIds: ["7"] } },
    [{ id: "7", name: "Cats", order: 1 }],
  );
  const expected = [{ link: "https://tenor.com/view/happy-cat-gif-123", src: "https://media.tenor.com/abcAAAPo/happy-cat.mp4", width: 498, height: 280, order: 300, tags: ["Cats"] }];
  assert.deepEqual(parseImport(JSON.stringify({ settings })), expected);
  assert.deepEqual(parseImport(`"${settings}"`), expected);
  assert.deepEqual(decodeFavorites(new Uint8Array()), []);
});

test("import gives useful errors and accepts links", () => {
  assert.throws(() => parseImport('{"settings": "abc'), /incomplete/);
  assert.throws(() => parseImport('{"foo": 1}'), /settings-proto/);
  assert.throws(() => parseImport(encode({ "https://example.com/a-much-longer-link.gif": { src: "x" } }).slice(0, 44)), /copied in full/);
  assert.deepEqual(parseImport("a https://x.com/1.gif\nhttps://x.com/2.gif https://x.com/1.gif").map((g) => g.link), ["https://x.com/1.gif", "https://x.com/2.gif"]);
  assert.deepEqual(parseImport("hello"), []);
});

test("names and filenames", () => {
  assert.equal(nameFromLink("https://tenor.com/view/ben-stiller-zoolander-gif-12345"), "ben stiller zoolander");
  assert.equal(nameFromLink("https://giphy.com/gifs/happy-dance-l0HlBO7eyXzSZkJri"), "happy dance");
  assert.equal(nameFromLink("https://cdn.discordapp.com/attachments/1/2/my_cat%20pic.gif?ex=1"), "my cat pic");
  assert.equal(safeFileStem('a/b:c*?"<>|'), "a b c");
  assert.equal(safeFileStem("CON"), "_CON");
  assert.equal(safeFileStem("../.."), "gif");
  assert.equal(safeFileStem("hi. "), "hi");
});

test("candidate URLs", () => {
  assert.deepEqual(candidates("//media.tenor.com/x-_1AAAPo/cat.mp4", "https://tenor.com/view/cat-gif-1", true), [
    "https://media.tenor.com/x-_1AAAAC/cat.gif", "https://media.tenor.com/x-_1AAAPo/cat.mp4", "https://tenor.com/view/cat-gif-1",
  ]);
  assert.equal(candidates("https://media.tenor.com/xAAAPo/cat.mp4", "", false)[0], "https://media.tenor.com/xAAAPo/cat.mp4");
  assert.equal(candidates("https://images-ext-1.discordapp.net/external/HaSh/https/i.imgur.com/a.gif", "", true)[0], "https://i.imgur.com/a.gif");
});

test("download falls back, follows pages, and rejects non-media", async () => {
  const pages: Record<string, () => Response> = {
    "https://a/dead": () => new Response("", { status: 404 }),
    "https://a/page": () => new Response('<meta property="og:image" content="/x.gif?a=1&amp;b=2">'),
    "https://a/x.gif?a=1&b=2": () => new Response(gifBytes()),
    "https://a/html": () => new Response("<p>nope"),
  };
  const f = async (u: string) => pages[u]!();
  assert.equal((await download(["https://a/dead", "https://a/page"], f, 1)).ext, "gif");
  await assert.rejects(download(["https://a/html"], f, 1), /doesn't lead/);
  await assert.rejects(download(["https://a/dead"], f, 1), /dead/);
  let tries = 0;
  await download(["https://a/busy"], async () => (++tries < 3 ? new Response("", { status: 503 }) : new Response(gifBytes())), 1);
  assert.equal(tries, 3);
  assert.equal(sniff(Buffer.from("....ftypisom")), "mp4");
});

const item = (n: number, link = `https://x.com/${n}/cat-${n}.gif`) => ({ link, src: link, width: 0, height: 0, order: n, tags: [] });

test("backup, re-import, reopen", async () => {
  const dir = tmp();
  const { lib } = open(dir, serve);
  assert.deepEqual(lib.importBackups([item(1), item(2)]), { found: 2, added: 2 });
  await lib.whenIdle();
  assert.deepEqual(fs.readdirSync(path.join(dir, "Backups")).sort(), ["cat 1.gif", "cat 2.gif"]);
  assert.deepEqual([lib.gifs[0]!.width, lib.gifs[0]!.height], [200, 100]);
  // Unfavorited #1 in Discord: it must stay backed up.
  assert.deepEqual(lib.importBackups([item(2), item(3)]), { found: 2, added: 1 });
  await lib.whenIdle();
  lib.close();
  const again = open(dir, async () => assert.fail("nothing should be downloaded again"));
  assert.equal(again.lib.gifs.length, 3);
  assert.equal(again.lib.pending, 0);
});

test("same names don't overwrite each other", async () => {
  const dir = tmp();
  const { lib } = open(dir, serve);
  lib.importBackups([item(1, "https://a.com/image0.gif"), item(2, "https://b.com/IMAGE0.gif"), item(3, "https://c.com/image0.gif")]);
  await lib.whenIdle();
  assert.equal(new Set(fs.readdirSync(path.join(dir, "Backups")).map((f) => f.toLowerCase())).size, 3);
});

test("favorites and backups are independent", async () => {
  const dir = tmp();
  const { lib, trashed } = open(dir, serve);
  lib.importBackups([item(1)]);
  await lib.whenIdle();
  const id = lib.gifs[0]!.id;
  await lib.setFavorite(id, true);
  await lib.removeBackup(id);
  assert.equal(lib.gifs.length, 1);
  await lib.setFavorite(id, false);
  assert.equal(lib.gifs.length, 0);
  assert.equal(trashed.length, 1);
  lib.addFavorite({ link: "https://k/1.gif", preview: "", name: "from klipy", tags: ["t"], width: 1, height: 1 });
  await lib.whenIdle();
  assert.deepEqual(fs.readdirSync(path.join(dir, "Favorites")), ["from klipy.gif"]);
  assert.equal(lib.gifs[0]!.backup, false);
});

test("starred GIFs skip the backup queue, and a restart resumes newest first", async () => {
  const dir = tmp();
  const asked: string[] = [];
  const stuck = (url: string) => (asked.push(url), new Promise<Response>(() => {}));
  const { lib } = open(dir, stuck);
  lib.importBackups(Array.from({ length: 50 }, (_, i) => item(i)));
  assert.equal(asked.length, 4);
  const star = (n: number) => lib.addFavorite({ link: `https://k/${n}.gif`, preview: "", name: `s${n}`, tags: [], width: 1, height: 1 });
  star(1);
  assert.equal(asked.at(-1), "https://k/1.gif"); // started at once, though all slots were busy
  lib.close();

  const resumed: string[] = [];
  const again = open(dir, async (url) => (resumed.push(url), serve(url))).lib;
  await again.whenIdle();
  assert.equal(resumed[0], "https://k/1.gif");
  assert.deepEqual(resumed.slice(1, 4), [49, 48, 47].map((n) => item(n).link));
  assert.equal(resumed.length, 51);
});

test("converting saved Tenor GIFs both ways", async () => {
  assert.equal(tenorAs("https://media1.tenor.com/m/x-_1AAAAC/cat.gif", "mp4"), "https://media1.tenor.com/m/x-_1AAAPo/cat.mp4");
  assert.equal(tenorAs("https://static.klipy.com/a/b.gif", "mp4"), null);
  const dir = tmp();
  const mp4 = Buffer.from("....ftypisom-video");
  let preferGif = true, broken = true;
  const messages: string[] = [];
  const lib = new Library(dir, {
    preferGif: () => preferGif, onChange: () => {}, onMessage: (m) => messages.push(m), retryDelay: 1, trash: async () => {},
    fetch: async (u) => u.endsWith(".mp4") ? (broken && u.includes("dog") ? new Response("", { status: 404 }) : new Response(mp4)) : new Response(gifBytes()),
  });
  const tenor = (n: string, order: number) => ({ ...item(order, `https://tenor.com/view/${n}-gif-${order}`), src: `https://media.tenor.com/${n}AAAPo/${n}.mp4` });
  lib.importBackups([tenor("cat", 1), tenor("dog", 2), item(3)]);
  await lib.whenIdle();
  const files = () => fs.readdirSync(path.join(dir, "Backups")).sort();
  assert.deepEqual(files(), ["cat 3.gif", "cat.gif", "dog.gif"]);
  preferGif = false;
  assert.equal(lib.convertSaved(), 2);
  await lib.whenIdle();
  assert.deepEqual(files(), ["cat 3.gif", "cat.mp4", "dog.gif"]); // dog failed: original kept
  assert.match(messages.pop()!, /^1 couldn't/);
  assert.ok(lib.gifs.every((g) => g.file && !g.error));
  assert.equal(lib.convertSaved(), 0); // Tenor said it doesn't exist: not offered again
  for (const g of lib.gifs) delete g.oneType;
  broken = false;
  assert.equal(lib.convertSaved(), 1);
  await lib.whenIdle();
  assert.deepEqual(files(), ["cat 3.gif", "cat.mp4", "dog.mp4"]);
  preferGif = true;
  assert.equal(lib.convertSaved(), 2);
  await lib.whenIdle();
  assert.deepEqual(files(), ["cat 3.gif", "cat.gif", "dog.gif"]);
});

test("folder edits outside the app are picked up", async () => {
  const dir = tmp();
  const { lib } = open(dir, serve);
  lib.importBackups([item(1), item(22)]);
  await lib.whenIdle();
  const b = path.join(dir, "Backups");
  fs.renameSync(path.join(b, "cat 1.gif"), path.join(b, "renamed.gif"));
  fs.rmSync(path.join(b, "cat 22.gif"));
  fs.writeFileSync(path.join(b, "dropped in.gif"), gifBytes(500));
  lib.scan();
  const by = Object.fromEntries(lib.gifs.map((g) => [g.name, g]));
  assert.equal(by["renamed"]!.link, item(1).link);
  assert.equal(by["cat 22"]!.error, "File was deleted");
  assert.equal(by["dropped in"]!.width, 200);
  lib.retryFailed();
  await lib.whenIdle();
  assert.ok(fs.existsSync(path.join(b, "cat 22.gif")));
  lib.edit(by["renamed"]!.id, "new name", ["a", " a", ""]);
  assert.ok(fs.existsSync(path.join(b, "new name.gif")));
  assert.deepEqual(by["renamed"]!.tags, ["a"]);
  // An unavailable folder is not a mass deletion.
  fs.renameSync(b, `${b}-away`);
  lib.scan();
  assert.ok(lib.gifs.every((g) => g.file));
});

test("a damaged index keeps the files", async () => {
  const dir = tmp();
  const { lib } = open(dir, serve);
  lib.importBackups([item(1)]);
  await lib.whenIdle();
  lib.close();
  fs.writeFileSync(path.join(dir, "library.json"), "{oops");
  assert.equal(open(dir, serve).lib.gifs[0]!.name, "cat 1");
  assert.ok(fs.readdirSync(dir).some((f) => f.includes("damaged")));
});

test("keyword search", () => {
  const g = { name: "Café Dance", tags: ["party"], link: "https://tenor.com/view/bongo-gif-1", file: "Backups/x.gif" };
  for (const q of ["", "cafe", "dance caf", "PARTY bongo"]) assert.ok(matches(g, q), q);
  assert.ok(!matches(g, "cafe cat"));
  assert.ok(!matches(g, "backups"));
});

test("klipy results drop ads and errors hide the key", async () => {
  const media = (u: string) => ({ url: u, width: 10, height: 20 });
  const reply = { result: true, data: { has_next: true, data: [
    { type: "ad" }, { type: "gif", slug: "s", title: "T", tags: ["x"], file: { hd: { gif: media("https://s/hd.gif") }, sm: { webp: media("https://s/sm.webp") } } },
  ] } };
  let asked = "";
  const page = await searchKlipy("KEY", "cat dog", 2, async (u) => ((asked = u), Response.json(reply)));
  assert.equal(asked, "https://api.klipy.com/api/v1/KEY/gifs/search?q=cat+dog&page=2&per_page=30&content_filter=medium");
  assert.deepEqual(page, { hasNext: true, gifs: [{ link: "https://s/hd.gif", preview: "https://s/sm.webp", name: "T", tags: ["x"], width: 10, height: 20 }] });
  await assert.rejects(searchKlipy("KEY", "", 1, async () => { throw new Error("KEY"); }), (e: Error) => !e.message.includes("KEY"));
});

test("updates: newer only, right file, verified download", async () => {
  assert.ok(isNewer("0.10.0", "0.9.9") && !isNewer("0.2.0", "0.2.0") && !isNewer("0.1.9", "0.2.0"));
  const base = "https://github.com/ksox99/discordgifbackup/releases/download/v1.2.3/";
  const data = Buffer.from("new version");
  const digest = `sha256:${(await import("node:crypto")).createHash("sha256").update(data).digest("hex")}`;
  const asset = (name: string, url = base + name) => ({ name, browser_download_url: url, digest });
  const reply = (assets: object[], status = 200) => async () => Response.json({ tag_name: "v1.2.3", assets }, { status });
  const all = reply([asset("GIF-Backup-1.2.3-linux-x86_64.AppImage"), asset("GIF-Backup-1.2.3-windows-setup.exe"), asset("GIF-Backup-1.2.3-windows-portable.exe")]);
  assert.equal(await findUpdate("1.2.3", "setup", all), null);
  assert.equal(await findUpdate("1.0.0", "setup", reply([], 404)), null);
  assert.match((await findUpdate("1.0.0", "setup", all))!.file!.url, /windows-setup\.exe$/);
  assert.equal((await findUpdate("1.0.0", "manual", all))!.file, null);
  assert.equal((await findUpdate("1.0.0", "appimage", reply([asset("x-linux-x86_64.AppImage", "https://evil.example/x")])))!.file, null);

  const target = path.join(tmp(), "app");
  fs.writeFileSync(target, "old version");
  const file = { url: "u", sha256: digest.slice(7) };
  await assert.rejects(downloadUpdate(file, target, async () => new Response("tampered"), () => {}), /damaged/);
  assert.equal(fs.readFileSync(target, "utf8"), "old version");
  await downloadUpdate(file, target, async () => new Response(data), () => {});
  assert.equal(fs.readFileSync(target, "utf8"), "new version");
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["app"]);
});

test("20,000 GIFs stay fast", async () => {
  const dir = tmp();
  const { lib } = open(dir, serve);
  const time = async (label: string, limit: number, fn: () => unknown) => {
    const t = performance.now();
    await fn();
    const ms = performance.now() - t;
    console.log(`  ${label}: ${ms.toFixed(0)} ms`);
    assert.ok(ms < limit, `${label} took ${ms} ms`);
  };
  await time("import and save 20k files", 60_000, async () => {
    lib.importBackups(Array.from({ length: 20_000 }, (_, i) => item(i)));
    await lib.whenIdle();
  });
  await time("rescan", 1500, () => lib.scan());
  await time("write index", 1500, () => lib.close());
  let again!: Library;
  await time("open", 3000, () => (again = open(dir, serve).lib));
  assert.equal(again.gifs.length, 20_000);
  const gifs = again.gifs;
  await time("first search", 1000, () => assert.equal(gifs.filter((g) => matches(g, "cat 19999")).length, 1));
  await time("next search", 100, () => gifs.filter((g) => matches(g, "cat 1")).length);
  let grid!: Masonry;
  await time("layout", 200, () => (grid = new Masonry(gifs, 360)));
  assert.ok(grid.visible(500_000, 501_000).length < 40);
  again.close();
  fs.rmSync(dir, { recursive: true });
});
