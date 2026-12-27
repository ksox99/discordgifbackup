import type { RemoteGif, SearchPage } from "./shared.ts";

interface Media { url: string; width: number; height: number }
type Variants = Partial<Record<"gif" | "webp" | "mp4", Media>>;
interface Item {
  slug?: string;
  title?: string;
  tags?: string[];
  type?: string;
  file?: Partial<Record<"hd" | "md" | "sm" | "xs", Variants>>;
}
interface Reply {
  result?: boolean;
  data?: { data?: Item[]; has_next?: boolean };
  errors?: { message?: string[] };
}

const BASE = process.env.GIFBACKUP_KLIPY_URL ?? "https://api.klipy.com";

export async function searchKlipy(
  key: string, query: string, page: number, fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<SearchPage> {
  const q = query.trim();
  const url = new URL(`${BASE}/api/v1/${encodeURIComponent(key)}/gifs/${q ? "search" : "trending"}`);
  if (q) url.searchParams.set("q", q);
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", "30");
  url.searchParams.set("content_filter", "medium");

  // Error text must never include the URL: it contains the key.
  let res: Response;
  try {
    res = await fetchFn(url.href, { signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Couldn't reach Klipy. Check your connection.");
  }
  const body = (await res.json().catch(() => null)) as Reply | null;
  if (!res.ok || !body || body.result === false) {
    const reason = body?.errors?.message?.join?.(" ");
    if (res.status === 429) throw new Error("Klipy's request limit was reached. Try again later.");
    throw new Error(reason || `Klipy search failed (${res.status}). Check your key in Settings.`);
  }
  return {
    gifs: (body.data?.data ?? []).flatMap((i) => toGif(i) ?? []),
    hasNext: body.data?.has_next ?? false,
  };
}

function toGif(item: Item): RemoteGif | null {
  if (item.type !== "gif") return null; // results can include ads
  const f = item.file;
  const full = f?.hd?.gif ?? f?.md?.gif ?? f?.sm?.gif;
  const preview = f?.sm?.webp ?? f?.sm?.gif ?? f?.md?.gif ?? full;
  if (!full || !preview) return null;
  return {
    link: full.url,
    preview: preview.url,
    name: item.title || item.slug || "gif",
    tags: item.tags ?? [],
    width: full.width || 0,
    height: full.height || 0,
  };
}
