/**
 * Reads favorites out of Discord's `settings-proto/2` response:
 * JSON `{ "settings": "<base64 protobuf>" }`, where the protobuf is FrecencyUserSettings.
 * Only the fields we need are decoded; everything else is skipped.
 */

export interface ImportedGif {
  link: string;
  src: string;
  width: number;
  height: number;
  order: number;
  tags: string[];
}

type Field = { no: number; value: number | Uint8Array };

function* fields(buf: Uint8Array): Generator<Field> {
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) throw new Error("truncated");
      const b = buf[pos++]!;
      result += (b & 0x7f) * 2 ** (7 * i);
      if (b < 0x80) return result;
    }
    throw new Error("bad varint");
  };
  const take = (n: number): Uint8Array => {
    if (pos + n > buf.length) throw new Error("truncated");
    return buf.subarray(pos, (pos += n));
  };
  while (pos < buf.length) {
    const key = varint();
    const no = Math.floor(key / 8);
    if (no === 0) throw new Error("bad field");
    switch (key % 8) {
      case 0: yield { no, value: varint() }; break;
      case 1: yield { no, value: take(8) }; break;
      case 2: yield { no, value: take(varint()) }; break;
      case 5: yield { no, value: take(4) }; break;
      default: throw new Error("bad wire type");
    }
  }
}

const text = (v: Field["value"]): string => (typeof v === "number" ? "" : new TextDecoder().decode(v));
const num = (v: Field["value"]): number => (typeof v === "number" ? v : 0);
const bytes = (v: Field["value"]): Uint8Array => {
  if (typeof v === "number") throw new Error("unexpected number");
  return v;
};

export function decodeFavorites(proto: Uint8Array): ImportedGif[] {
  const out: (ImportedGif & { categories: string[] })[] = [];
  const categories = new Map<string, string>();
  for (const top of fields(proto)) {
    if (top.no !== 2) continue; // favorite_gifs
    for (const f of fields(bytes(top.value))) {
      if (f.no === 1) {
        const gif = { link: "", src: "", width: 0, height: 0, order: 0, tags: [] as string[], categories: [] as string[] };
        for (const entry of fields(bytes(f.value))) {
          if (entry.no === 1) gif.link = text(entry.value);
          if (entry.no !== 2) continue;
          for (const g of fields(bytes(entry.value))) {
            if (g.no === 2) gif.src = text(g.value);
            else if (g.no === 3) gif.width = num(g.value);
            else if (g.no === 4) gif.height = num(g.value);
            else if (g.no === 5) gif.order = num(g.value);
            else if (g.no === 6) gif.categories.push(text(g.value));
          }
        }
        if (gif.link || gif.src) out.push(gif);
      } else if (f.no === 3) {
        let id = "", name = "";
        for (const c of fields(bytes(f.value))) {
          if (c.no === 1) id = text(c.value);
          else if (c.no === 2) name = text(c.value);
        }
        if (id && name) categories.set(id, name);
      }
    }
  }
  return out.map(({ categories: ids, ...g }) => ({
    ...g,
    link: g.link || g.src,
    src: g.src || g.link,
    tags: ids.flatMap((id) => categories.get(id) ?? []),
  }));
}

/** Accepts the copied response (JSON or just the base64 part), or any text containing links. */
export function parseImport(input: string): ImportedGif[] {
  const trimmed = input.trim();
  let base64: string | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const settings = (JSON.parse(trimmed) as { settings?: unknown }).settings;
      if (typeof settings === "string") base64 = settings;
    } catch {
      throw new Error("That looks like an incomplete copy. Copy the whole response and try again.");
    }
    if (base64 === null) throw new Error("That isn't the favorites response. Look for the request ending in settings-proto/2.");
  } else if (/^"?[A-Za-z0-9+/\s]{40,}={0,2}"?$/.test(trimmed) && !/https?:/.test(trimmed)) {
    base64 = trimmed.replace(/["\s]/g, "");
  }
  if (base64 !== null) {
    try {
      return decodeFavorites(Buffer.from(base64, "base64"));
    } catch {
      throw new Error("Couldn't read that response. Make sure it's from settings-proto/2 and copied in full.");
    }
  }
  const links = [...new Set(trimmed.match(/https?:\/\/[^\s<>"']+/g) ?? [])];
  // First pasted link counts as the newest, matching how a list reads.
  return links.map((link, i) => ({ link, src: link, width: 0, height: 0, order: links.length - i, tags: [] }));
}
