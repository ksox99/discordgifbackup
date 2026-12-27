import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO = "ksox99/discordgifbackup";
const API = process.env.GIFBACKUP_UPDATE_URL ?? "https://api.github.com";
const DOWNLOADS = process.env.GIFBACKUP_UPDATE_URL ?? `https://github.com/${REPO}/releases/download/`;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** How this copy was installed, which decides how it can be replaced. */
export type Install = "appimage" | "setup" | "manual";

export interface Release {
  version: string;
  page: string;
  /** Null when this kind of install can't update itself. */
  file: { url: string; sha256: string } | null;
}

export function isNewer(a: string, b: string): boolean {
  const parts = (v: string) => v.split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** The newest release, or null if this version is up to date. */
export async function findUpdate(current: string, install: Install, fetchFn: Fetch): Promise<Release | null> {
  let res: Response;
  try {
    res = await fetchFn(`${API}/repos/${REPO}/releases/latest`, {
      headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000), credentials: "omit", cache: "no-store",
    });
  } catch {
    throw new Error("Couldn't reach GitHub. Check your connection.");
  }
  if (res.status === 404) return null; // nothing released yet
  if (!res.ok) throw new Error(`GitHub couldn't check for updates (${res.status}). Try again later.`);
  const body = (await res.json()) as {
    tag_name: string;
    assets: { name: string; browser_download_url: string; digest?: string | null }[];
  };
  const version = /^v(\d+\.\d+\.\d+)$/.exec(body.tag_name)?.[1];
  if (!version || !isNewer(version, current)) return null;

  const suffix = { appimage: "-linux-x86_64.AppImage", setup: "-windows-setup.exe", manual: null }[install];
  const asset = suffix && body.assets.find((a) => a.name.endsWith(suffix));
  const sha256 = asset && /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "")?.[1];
  return {
    version,
    page: `https://github.com/${REPO}/releases/tag/v${version}`,
    file: asset && sha256 && asset.browser_download_url.startsWith(DOWNLOADS) ? { url: asset.browser_download_url, sha256 } : null,
  };
}

/** Downloads to `target`, which only ever appears complete and with the right checksum. */
export async function downloadUpdate(
  file: { url: string; sha256: string }, target: string, fetchFn: Fetch, onProgress: (percent: number) => void,
): Promise<void> {
  const part = `${target}.part`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const out = fs.openSync(part, "w", 0o755);
  try {
    const hash = createHash("sha256");
    try {
      const res = await fetchFn(file.url, { signal: AbortSignal.timeout(30 * 60_000), credentials: "omit" });
      if (!res.ok || !res.body) throw new Error(String(res.status));
      const total = Number(res.headers.get("content-length"));
      let size = 0, shown = -1;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        fs.writeSync(out, chunk);
        size += chunk.length;
        const percent = total ? Math.floor((size / total) * 100) : 0;
        if (percent !== shown) onProgress((shown = percent));
      }
    } catch (e) {
      throw new Error(`The update didn't download: ${(e as Error).message}`);
    }
    if (hash.digest("hex") !== file.sha256) throw new Error("The update was damaged in transit. Try again.");
    fs.closeSync(out);
    fs.renameSync(part, target);
  } catch (e) {
    try {
      fs.closeSync(out);
    } catch {
      // already closed
    }
    fs.rmSync(part, { force: true });
    throw e;
  }
}
