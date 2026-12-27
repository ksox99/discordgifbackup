export const MEDIA_TYPES: Record<string, string> = {
  gif: "image/gif", webp: "image/webp", png: "image/png", jpg: "image/jpeg", avif: "image/avif",
  mp4: "video/mp4", webm: "video/webm",
};

export const DEAD = "Link is dead";
const MAX_BYTES = 150 * 1024 * 1024;

/** Identify a file by content; servers and URLs lie about extensions. */
export function sniff(b: Buffer): string | null {
  const ascii = (from: number, to: number) => b.toString("latin1", from, to);
  if (ascii(0, 4) === "GIF8") return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(0, 3) === "\xff\xd8\xff") return "jpg";
  if (ascii(4, 8) === "ftyp") return ascii(8, 11) === "avi" ? "avif" : "mp4";
  if (ascii(0, 4) === "\x1a\x45\xdf\xa3") return "webm";
  return null;
}

export function normalizeUrl(url: string): string {
  return url.startsWith("//") ? `https:${url}` : url;
}

/**
 * Tenor serves each GIF in several formats, told apart by the end of the media ID.
 * Returns the address of the same GIF as another type, or null if it isn't a Tenor file.
 */
export function tenorAs(raw: string, type: "gif" | "mp4"): string | null {
  const m = /^(https:\/\/media\d*\.tenor\.co(?:m)?\/(?:m\/)?[\w-]+)AAA[A-Za-z0-9]{2}\/([^?]+)\.(?:mp4|webm|gif|webp)(?:\?.*)?$/.exec(normalizeUrl(raw));
  return m && `${m[1]}${type === "gif" ? "AAAAC" : "AAAPo"}/${m[2]}.${type}`;
}

/** Whether a saved GIF can be swapped for the preferred file type. */
export function convertible(gif: { file: string | null; src: string; oneType?: boolean }, preferGif: boolean): boolean {
  return !!gif.file && !gif.oneType && gif.file.toLowerCase().endsWith(preferGif ? ".mp4" : ".gif") && !!tenorAs(gif.src, "gif");
}

/** URLs worth trying for a GIF, best first. */
export function candidates(src: string, link: string, preferGif: boolean): string[] {
  const urls: string[] = [];
  const add = (raw: string) => {
    if (!raw) return;
    const url = normalizeUrl(raw);
    if (preferGif) {
      // Discord stores Tenor favorites as MP4.
      const gif = /\.(mp4|webm)$/.test(url) && tenorAs(url, "gif");
      if (gif) urls.push(gif);
    }
    urls.push(url);
  };
  // Discord proxies outside images; the original address is embedded in the path.
  const proxied = /\/external\/[^/]+\/(?:[^/]*%3[DF][^/]*\/)?(https?)\/([^?]+)/.exec(src);
  if (proxied) add(`${proxied[1]}://${proxied[2]}`);
  add(src);
  add(link);
  return [...new Set(urls)].filter((u) => /^https?:\/\//.test(u));
}

export interface Download {
  data: Buffer;
  ext: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Try each candidate in turn. Web pages are followed once to the media they advertise. */
export async function download(urls: string[], fetchFn: Fetch, retryDelay = 2000): Promise<Download> {
  const queue = urls.map((url) => ({ url, page: true }));
  let lastError = "No usable link";
  while (queue.length) {
    const { url, page } = queue.shift()!;
    try {
      const data = await fetchBytes(url, fetchFn, retryDelay);
      const ext = sniff(data);
      if (ext) return { data, ext };
      const found = page ? mediaFromPage(data.toString("utf8", 0, 1024 * 1024), url) : [];
      if (found.length) queue.unshift(...found.map((u) => ({ url: u, page: false })));
      else lastError = "Link doesn't lead to a GIF";
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(lastError);
}

async function fetchBytes(url: string, fetchFn: Fetch, retryDelay: number): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, { signal: AbortSignal.timeout(60_000), credentials: "omit" });
    } catch {
      if (attempt < 2) {
        await sleep(retryDelay * 2 ** attempt);
        continue;
      }
      throw new Error("Couldn't connect");
    }
    if (res.ok) {
      if (Number(res.headers.get("content-length")) > MAX_BYTES) {
        await res.body?.cancel();
        throw new Error("File is too large");
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (res.body) {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size > MAX_BYTES) throw new Error("File is too large");
          chunks.push(chunk);
        }
      }
      return Buffer.concat(chunks);
    }
    await res.body?.cancel();
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      const wait = Number(res.headers.get("retry-after")) * 1000;
      await sleep(Math.min(wait || retryDelay * 2 ** attempt, 60_000));
      continue;
    }
    throw new Error(res.status === 404 || res.status === 403 || res.status === 410 ? DEAD : `Server error ${res.status}`);
  }
}

function mediaFromPage(html: string, base: string): string[] {
  const urls: string[] = [];
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/(?:property|name)=["'](?:og:image|og:video|twitter:image)(?::(?:secure_)?url)?["']/i.test(tag)) continue;
    const content = /content=["']([^"']+)["']/i.exec(tag)?.[1]?.replace(/&amp;/g, "&");
    if (!content) continue;
    try {
      urls.push(new URL(content, base).href);
    } catch {
      // ignore malformed URLs
    }
  }
  const rank = (u: string) => (/\.gif(\?|$)/i.test(u) ? 0 : /\.(mp4|webm|webp)(\?|$)/i.test(u) ? 1 : 2);
  return [...new Set(urls)].sort((a, b) => rank(a) - rank(b));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A readable name from a GIF link, e.g. tenor.com/view/happy-cat-gif-123 -> "happy cat". */
export function nameFromLink(link: string): string {
  let url: URL;
  try {
    url = new URL(normalizeUrl(link));
  } catch {
    return "gif";
  }
  let name = url.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep the raw form
  }
  name = name.replace(/\.(gif|gifv|mp4|webm|webp|png|jpe?g|avif)$/i, "");
  if (/(^|\.)tenor\.com$/.test(url.hostname)) name = name.replace(/(?:-(?:gif|sticker))?-\d+$/i, "");
  if (/(^|\.)giphy\.com$/.test(url.hostname)) name = name.replace(/-[A-Za-z0-9]{10,}$/, "");
  return name.replace(/[-_+\s]+/g, " ").trim() || "gif";
}

/** Safe on both Windows and Linux. */
export function safeFileStem(name: string): string {
  let stem = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  stem = [...stem].slice(0, 60).join("").replace(/^\.+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(stem)) stem = `_${stem}`;
  return stem || "gif";
}

export function gifSize(b: Buffer, ext: string): [number, number] | null {
  if (ext === "gif" && b.length >= 10) return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (ext === "png" && b.length >= 24) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  return null;
}
