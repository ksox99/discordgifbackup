// Drives the real app against local stand-ins for Discord and Klipy.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { FrecencyUserSettings } from "discord-protos";
import { _electron } from "playwright-core";

const electronPath = process.env.E2E_APP ? path.resolve(process.env.E2E_APP) : createRequire(import.meta.url)("electron");
const shots = process.env.SHOTS;
const part = process.argv[2]; // "flow", "large" or "update" (needs E2E_APP and E2E_UPDATE)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "gif-e2e-"));
let libraryDir = path.join(root, "library");

/** A small animated GIF: two flat frames. */
function makeGif(w, h, colors) {
  const u16 = (n) => [n & 255, n >> 8];
  const table = colors.flat();
  while (table.length < 12) table.push(0);
  const frame = (index) => {
    // Uncompressed LZW: 3-bit codes with a clear code before the table can grow.
    const bits = [];
    const code = (c) => { for (let i = 0; i < 3; i++) bits.push((c >> i) & 1); };
    for (let i = 0; i < w * h; i++) { if (i % 2 === 0) code(4); code(index); }
    code(5);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b, j) => a | (b << j), 0));
    const blocks = [];
    for (let i = 0; i < data.length; i += 255) { const b = data.slice(i, i + 255); blocks.push(b.length, ...b); }
    return [0x21, 0xf9, 4, 0, ...u16(50), 0, 0, 0x2c, 0, 0, 0, 0, ...u16(w), ...u16(h), 0, 2, ...blocks, 0];
  };
  return Buffer.from([...Buffer.from("GIF89a"), ...u16(w), ...u16(h), 0xf1, 0, 0, ...table,
    0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0, ...frame(0), ...frame(1), 0x3b]);
}
const hue = (i) => [90 + ((i * 67) % 150), 70 + ((i * 41) % 150), 90 + ((i * 97) % 150)];
const media = (i) => makeGif(48, [27, 48, 36, 60][i % 4], [hue(i), hue(i + 1)]);

let base;
const names = ["ben-stiller-zoolander", "lego-man-falling", "make-a-gif-kiss", "gimli-table", "happy-cat", "bongo-dance", "dead-link"];
const favorites = () => FrecencyUserSettings.toBinary(FrecencyUserSettings.create({
  favoriteGifs: {
    gifs: Object.fromEntries(names.map((n, i) => [`${base}/view/${n}.gif`, { format: 1, src: `${base}/${n === "dead-link" ? "gone" : "media"}/${i}.gif`, width: 48, height: 48, order: 99 - i, categoryIds: [] }])),
    categories: [], hideTooltip: true,
  },
}));
let updateFile = null; // { name, data }
const seen = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, base);
  seen.push(`${req.method} ${url.pathname}`);
  const send = (type, body, code = 200) => res.writeHead(code, { "content-type": type }).end(body);
  if (url.pathname === "/app") return send("text/html", `<title>Discord</title><h1>Fake Discord</h1><button onclick="fetch('/api/v9/users/@me/settings-proto/2',{headers:{authorization:'secret'}})">GIFs</button>`);
  if (url.pathname === "/api/v9/users/@me/settings-proto/2") return send("application/json", JSON.stringify({ settings: Buffer.from(favorites()).toString("base64") }));
  if (url.pathname.endsWith("/releases/latest")) {
    const assets = updateFile ? [{ name: updateFile.name, browser_download_url: `${base}/update`, digest: `sha256:${createHash("sha256").update(updateFile.data).digest("hex")}` }] : [];
    return send("application/json", JSON.stringify({ tag_name: "v99.0.0", assets }));
  }
  if (url.pathname === "/update") return res.writeHead(200, { "content-length": updateFile.data.length }).end(updateFile.data);
  if (url.pathname === "/xAAAAC/7.gif") return send("image/gif", media(7));
  if (url.pathname === "/xAAAPo/7.mp4") return send("video/mp4", Buffer.from("....ftypisom-not-really-a-video"));
  if (url.pathname.startsWith("/media/")) return send("image/gif", media(parseInt(url.pathname.slice(7), 10)));
  if (url.pathname.startsWith("/api/v1/")) {
    const page = Number(url.searchParams.get("page"));
    const f = (i) => ({ url: `https://static.klipy.com/media/${i}.gif`, width: 48, height: [27, 48, 36, 60][i % 4] });
    const data = Array.from({ length: 24 }, (_, k) => k + page * 24).map((i) => ({ type: "gif", slug: `k${i}`, title: `result ${i}`, tags: [], file: { hd: { gif: f(i) }, sm: { webp: f(i) } } }));
    return send("application/json", JSON.stringify({ result: true, data: { data, has_next: page < 3 } }));
  }
  send("text/plain", "gone", 404);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${server.address().port}`;

fs.mkdirSync(path.join(root, "data"));
fs.writeFileSync(path.join(root, "data/settings.json"), JSON.stringify({ libraryDir, closeAfterCopy: false, autoCheck: false }));
const launch = async () => {
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--no-sandbox", "--ozone-platform=x11"],
    env: { ...process.env, GIFBACKUP_DATA: path.join(root, "data"), GIFBACKUP_DISCORD_URL: `${base}/app`, GIFBACKUP_KLIPY_URL: base, GIFBACKUP_UPDATE_URL: base },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => { throw e; });
  page.on("console", (m) => m.type() === "error" && console.log("console:", m.text()));
  await page.waitForSelector("#status:not(:empty)");
  await page.evaluate(() => window.api.setPinned(true));
  return { app, page };
};
const shot = async (page, name) => {
  if (shots) await page.waitForTimeout(400).then(() => page.screenshot({ path: path.join(shots, `${name}.png`) }));
};

let app, page;
async function flow() {
  ({ app, page } = await launch());
  assert.match(await page.textContent("#empty"), /No GIFs yet/);

  // Log-in window: captures the list when the page loads it, then closes.
  await page.click("[data-act=import]");
  await shot(page, "import");
  const opened = app.waitForEvent("window", { timeout: 8000 });
  await page.click("[data-act=connect]");
  const discord = await opened;
  await discord.waitForURL(`${base}/app`);
  assert.equal(await discord.evaluate(() => typeof window.api), "undefined");
  const closed = discord.waitForEvent("close");
  await discord.click("button").catch(() => {});
  await closed;
  await page.waitForFunction(() => document.querySelector("#status").textContent === "7 GIFs, 1 failed");
  assert.equal(seen.filter((s) => s.includes("settings-proto")).length, 1, "the app must not send its own Discord request");
  assert.equal(fs.readdirSync(path.join(libraryDir, "Backups")).length, 6);
  await page.waitForFunction(() => [...document.querySelectorAll(".tile img")].filter((i) => i.naturalWidth === 48).length === 6);
  console.log("ok  back up through the login window");

  // Manual paste of the same list adds nothing new.
  await page.click("[data-act=import]");
  await page.click("summary");
  await page.fill("#paste", "{nope");
  await page.click("[data-act=paste]");
  assert.match(await page.textContent("#import-error"), /incomplete/);
  await page.fill("#paste", JSON.stringify({ settings: Buffer.from(favorites()).toString("base64") }));
  await page.click("[data-act=paste]");
  await page.waitForFunction(() => document.querySelector("#toast").textContent === "Found 7, 0 new");
  console.log("ok  manual paste");

  // Search and copy.
  await page.fill("#query", "cat hap");
  assert.equal(await page.locator(".tile").count(), 1);
  await page.click(".tile");
  await page.waitForFunction(() => document.querySelector("#toast").textContent === "Link copied");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), `${base}/view/happy-cat.gif`);
  assert.equal(await page.locator(".heart").count(), 0);
  await page.fill("#query", "zzz");
  assert.match(await page.textContent("#empty"), /Nothing matches/);
  await page.fill("#query", "happy");
  console.log("ok  search and copy");

  // Rename through the menu renames the file.
  await page.click(".tile", { button: "right" });
  await page.click("#menu >> text=Rename or tag");
  await page.fill("#e-name", "best cat");
  await page.fill("#e-tags", "cute, cat");
  await page.click("#edit >> text=Save");
  await page.waitForSelector(".tile[aria-label='best cat']");
  assert.ok(fs.existsSync(path.join(libraryDir, "Backups/best cat.gif")));
  console.log("ok  rename");

  // GIF search.
  await page.click("[data-tab=search]");
  assert.match(await page.textContent("#empty"), /Klipy key/);
  await app.evaluate(({ session, net }, base) => {
    session.defaultSession.protocol.handle("https", (r) => net.fetch(base + new URL(r.url).pathname));
  }, base);
  await page.click("#empty button");
  await page.fill("#s-key", "test-key");
  await page.click("#settings >> text=Close >> nth=-1");
  await page.waitForSelector(".tile img");
  await shot(page, "search");
  await page.fill("#query", "dance");
  await page.waitForTimeout(600);
  await page.evaluate(() => { document.querySelector("#scroller").scrollTop = 1e6; });
  await page.waitForTimeout(500);
  assert.ok(seen.includes("GET /api/v1/test-key/gifs/search"));
  await page.evaluate(() => { document.querySelector("#scroller").scrollTop = 0; });
  await page.waitForSelector(".tile[aria-label='result 24']");
  await page.hover(".tile[aria-label='result 24']");
  const star = ".tile[aria-label='result 24'] .heart";
  for (const [pressed, text] of [["true", "Added to favorites"], ["false", "Removed from favorites"], ["true", "Added to favorites"]]) {
    await page.click(star);
    await page.waitForSelector(`${star}[aria-pressed=${pressed}]`);
    await page.waitForFunction((t) => document.querySelector("#toast").textContent === t, text);
  }
  await page.mouse.move(5, 5);
  await page.waitForFunction((s) => getComputedStyle(document.querySelector(s)).opacity === "1", star);
  await shot(page, "starred");
  await page.click("[data-tab=library]");
  await page.fill("#query", "");
  await page.waitForFunction(() => document.querySelector("#status").textContent === "8 GIFs, 1 failed");
  assert.deepEqual(fs.readdirSync(path.join(libraryDir, "Favorites")), ["result 24.gif"]);
  console.log("ok  Klipy search and favoriting a result");

  await page.click("[data-tab=library]");
  await page.fill("#query", "");
  for (const theme of ["win98", "win98-dark", "win7", "win7-dark", "dos", "discord"]) {
    await page.evaluate((theme) => window.api.setSettings({ theme }), theme);
    await page.waitForSelector(`html[data-theme=${theme}]`);
    for (const width of [320, 380]) {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 560), width);
      await page.waitForFunction((w) => Math.abs(innerWidth - w) < 3, width);
      const right = await page.evaluate(() => document.querySelector("[data-act=settings]").getBoundingClientRect().right);
      assert.ok(right <= width, `${theme} header overflows at ${width}px (${right})`);
    }
    await shot(page, `theme-${theme}`);
  }
  for (const theme of ["win98-dark", "win7-dark", "dos", "discord"]) {
    await page.evaluate((theme) => window.api.setSettings({ theme }), theme);
    await page.waitForSelector(`html[data-theme=${theme}]`);
    await page.click("[data-act=settings]");
    assert.equal(await page.inputValue("#s-theme"), theme);
    await shot(page, `settings-${theme}`);
    await page.keyboard.press("Escape");
  }

  // Convert a saved Tenor GIF.
  await page.evaluate(() => window.api.importText("https://media.tenor.com/xAAAPo/7.mp4"));
  await page.waitForFunction(() => document.querySelector("#status").textContent === "9 GIFs, 1 failed");
  await page.click("[data-act=settings]");
  assert.ok(await page.isHidden("#convert"));
  await page.uncheck("#s-gif");
  await page.click("#convert:has-text('Convert 1 saved GIF to .mp4')");
  await page.waitForSelector("#convert", { state: "hidden" });
  const saved = fs.readdirSync(path.join(libraryDir, "Backups"));
  assert.ok(saved.includes("7.mp4") && !saved.includes("7.gif"));
  await page.keyboard.press("Escape");
  console.log("ok  convert to mp4");

  await page.click("[data-act=settings]");
  await page.click("#update");
  await page.waitForSelector("#update:has-text('99.0.0')");
  await page.keyboard.press("Escape");
  // The automatic check, from scratch: off means no dot, on means a dot.
  await app.close();
  ({ app, page } = await launch());
  assert.equal(await page.locator(".dot").count(), 0);
  await page.click("[data-act=settings]");
  await page.check("#s-check");
  await page.waitForSelector("[data-act=settings].dot");
  await page.waitForSelector("#update:has-text('99.0.0')");
  await page.keyboard.press("Escape");
  await shot(page, "update-dot");
  console.log("ok  finds an update");

  // Quitting saves the index.
  await app.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(libraryDir, "library.json"), "utf8")).gifs.length, 9);
}

async function large() {
  libraryDir = path.join(root, "large");
  fs.writeFileSync(path.join(root, "data/settings.json"), JSON.stringify({ libraryDir }));
  fs.mkdirSync(path.join(libraryDir, "Backups"), { recursive: true });
  const samples = Array.from({ length: 40 }, (_, i) => media(i));
  for (let i = 0; i < 20_000; i++) fs.writeFileSync(path.join(libraryDir, "Backups", `bulk ${i}.gif`), samples[i % 40]);
  const t = Date.now();
  ({ app, page } = await launch());
  await page.waitForFunction(() => document.querySelector("#status").textContent.startsWith("20,000"));
  console.log(`ok  opened 20,000 backups in ${Date.now() - t} ms (first scan of new files)`);
  const stats = await page.evaluate(async () => {
    const s = document.querySelector("#scroller");
    let worst = 0, most = 0, last = performance.now();
    for (let i = 0; i < 120; i++) {
      s.scrollTop = (i * s.scrollHeight) / 120;
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      most = Math.max(most, document.querySelectorAll(".tile").length);
    }
    const q = document.querySelector("#query");
    const type = (v) => { const a = performance.now(); q.value = v; q.dispatchEvent(new Event("input")); return performance.now() - a; };
    return { worst, most, search: Math.max(type("b"), type("bulk 1"), type("bulk 19999")), hits: document.querySelectorAll(".tile").length };
  });
  console.log(`ok  scrolling: worst frame ${stats.worst.toFixed(0)} ms, at most ${stats.most} tiles; slowest search ${stats.search.toFixed(0)} ms`);
  assert.ok(stats.most < 80);
  assert.equal(stats.hits, 1);
  assert.ok(stats.search < 500);
  await page.waitForSelector(".dot", { timeout: 10_000 });
  console.log("ok  startup check shows a dot");
}

/** A real self-update: the AppImage replaces itself; on Windows the installer runs and reopens the app. */
async function update() {
  const windows = process.platform === "win32";
  const data = fs.readFileSync(process.env.E2E_UPDATE);
  updateFile = windows
    ? { name: "GIF-Backup-99.0.0-windows-setup.exe", data }
    : { name: "GIF-Backup-99.0.0-linux-x86_64.AppImage", data: Buffer.concat([data, Buffer.from("new!")]) };
  ({ app, page } = await launch());
  const exited = new Promise((r) => app.process().once("exit", r));
  await page.click("[data-act=settings]");
  await page.click("#update");
  await page.waitForSelector("#update:has-text('Update to 99.0.0')");
  await page.click("#update").catch(() => {});
  if (!windows) {
    await page.waitForSelector("#update:has-text('Quit to finish')", { timeout: 30_000 });
    assert.ok(fs.readFileSync(electronPath).equals(updateFile.data));
    assert.ok(fs.statSync(electronPath).mode & 0o100);
    await page.click("#update").catch(() => {});
    await exited;
  } else {
    await exited;
    const running = () => execSync('tasklist /FI "IMAGENAME eq GIF Backup.exe"').toString().includes("GIF Backup.exe");
    const old = fs.statSync(electronPath).ctimeMs;
    const end = Date.now() + 60_000;
    while (Date.now() < end && !(running() && fs.existsSync(electronPath) && fs.statSync(electronPath).ctimeMs !== old)) await new Promise((r) => setTimeout(r, 500));
    assert.ok(running(), "the installer should reopen the app");
    assert.notEqual(fs.statSync(electronPath).ctimeMs, old, "the installer should replace the app");
    execSync('taskkill /F /IM "GIF Backup.exe"');
  }
  console.log("ok  updates itself");
}

try {
  if (part === "update") await update();
  if (part !== "large" && part !== "update") await flow();
  if (part !== "flow" && part !== "update") await large();
  console.log("ALL OK");
} finally {
  await app?.close().catch(() => {});
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
