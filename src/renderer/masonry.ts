export interface Box { index: number; x: number; y: number; w: number; h: number }

const GAP = 8;
const IDEAL = 185;

/**
 * Column layout that knows every position up front but only hands out what's on screen,
 * so 20 or 20,000 GIFs cost the same to scroll.
 */
export class Masonry {
  readonly height: number;
  private columns: Box[][];

  constructor(sizes: { width: number; height: number }[], total: number) {
    const count = Math.max(2, Math.floor((total + GAP) / (IDEAL + GAP)));
    const w = (total - GAP * (count - 1)) / count;
    const bottoms = new Array<number>(count).fill(0);
    this.columns = bottoms.map(() => []);
    sizes.forEach((s, index) => {
      let col = 0;
      for (let c = 1; c < count; c++) if (bottoms[c]! < bottoms[col]! - 0.5) col = c;
      const ratio = s.width > 0 && s.height > 0 ? s.height / s.width : 0.75;
      const h = Math.round(w * Math.min(2.2, Math.max(0.3, ratio)));
      this.columns[col]!.push({ index, x: col * (w + GAP), y: bottoms[col]!, w, h });
      bottoms[col]! += h + GAP;
    });
    this.height = Math.max(0, ...bottoms);
  }

  visible(top: number, bottom: number): Box[] {
    const out: Box[] = [];
    for (const col of this.columns) {
      let lo = 0, hi = col.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (col[mid]!.y + col[mid]!.h < top) lo = mid + 1;
        else hi = mid;
      }
      for (; lo < col.length && col[lo]!.y <= bottom; lo++) out.push(col[lo]!);
    }
    return out.sort((a, b) => a.index - b.index);
  }
}
