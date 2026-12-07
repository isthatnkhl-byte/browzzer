export interface NormPoint {
  x: number;
  y: number;
}

export interface StudioMarkItem {
  id: string;
  page: number;
  tool: "highlight" | "pen" | "underline" | "rect" | "note";
  color: string;
  strokeWidth: number;
  points?: NormPoint[];
  rect?: { x: number; y: number; w: number; h: number };
  text?: string;
  createdAt: number;
}

export function pointsToSmoothSvgPath(points: NormPoint[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    return `M ${points[0].x * 1000} ${points[0].y * 1000} L ${points[0].x * 1000 + 0.1} ${points[0].y * 1000}`;
  }
  if (points.length === 2) {
    return `M ${points[0].x * 1000} ${points[0].y * 1000} L ${points[1].x * 1000} ${points[1].y * 1000}`;
  }
  let d = `M ${points[0].x * 1000} ${points[0].y * 1000}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const cx = points[i].x * 1000;
    const cy = points[i].y * 1000;
    const nx = ((points[i].x + points[i + 1].x) / 2) * 1000;
    const ny = ((points[i].y + points[i + 1].y) / 2) * 1000;
    d += ` Q ${cx} ${cy} ${nx} ${ny}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x * 1000} ${last.y * 1000}`;
  return d;
}

function subdividePolyline(points: NormPoint[], maxStep = 0.004): NormPoint[] {
  if (points.length <= 1) return [...points];
  const out: NormPoint[] = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist > maxStep) {
      const steps = Math.ceil(dist / maxStep);
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        out.push({ x: a.x + dx * t, y: a.y + dy * t });
      }
    }
    out.push(b);
  }
  return out;
}

function distPointToSegmentSq(p: NormPoint, a: NormPoint, b: NormPoint): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq === 0) {
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq));
  const px = a.x + vx * t;
  const py = a.y + vy * t;
  const dx = p.x - px;
  const dy = p.y - py;
  return dx * dx + dy * dy;
}

function isPointInsideBrush(p: NormPoint, brush: NormPoint[], radiusSq: number): boolean {
  if (brush.length === 0) return false;
  if (brush.length === 1) {
    const dx = p.x - brush[0].x;
    const dy = p.y - brush[0].y;
    return dx * dx + dy * dy <= radiusSq;
  }
  for (let i = 1; i < brush.length; i += 1) {
    if (distPointToSegmentSq(p, brush[i - 1], brush[i]) <= radiusSq) {
      return true;
    }
  }
  return false;
}

function isPointInsideRect(
  p: NormPoint,
  rect: { x: number; y: number; w: number; h: number },
): boolean {
  return p.x >= rect.x && p.x <= rect.x + rect.w && p.y >= rect.y && p.y <= rect.y + rect.h;
}

function splitPolylineByPredicate(
  points: NormPoint[],
  shouldErase: (p: NormPoint) => boolean,
): { anyErased: boolean; segments: NormPoint[][] } {
  const dense = subdividePolyline(points, 0.004);
  const segments: NormPoint[][] = [];
  let current: NormPoint[] = [];
  let anyErased = false;

  for (const pt of dense) {
    if (shouldErase(pt)) {
      anyErased = true;
      if (current.length >= 2) {
        segments.push(current);
      }
      current = [];
    } else {
      current.push(pt);
    }
  }
  if (current.length >= 2) {
    segments.push(current);
  }
  return { anyErased, segments };
}

function applyPartialErase(
  marks: StudioMarkItem[],
  page: number,
  shouldErasePoint: (p: NormPoint) => boolean,
  pinRadius: number,
): StudioMarkItem[] {
  const next: StudioMarkItem[] = [];
  let seq = 0;

  for (const m of marks) {
    if (m.page !== page) {
      next.push(m);
      continue;
    }

    if (m.tool === "note" && m.rect) {
      const center = { x: m.rect.x, y: m.rect.y };
      const hit =
        shouldErasePoint(center) ||
        shouldErasePoint({ x: center.x - pinRadius, y: center.y }) ||
        shouldErasePoint({ x: center.x + pinRadius, y: center.y });
      if (!hit) next.push(m);
      continue;
    }

    if ((m.tool === "highlight" || m.tool === "pen") && m.points && m.points.length > 0) {
      const { anyErased, segments } = splitPolylineByPredicate(m.points, shouldErasePoint);
      if (!anyErased) {
        next.push(m);
      } else {
        for (const seg of segments) {
          seq += 1;
          next.push({
            ...m,
            id: `${m.id}-part-${seq}`,
            points: seg,
          });
        }
      }
      continue;
    }

    if (m.tool === "underline" && m.rect) {
      const y = m.rect.y + m.rect.h;
      const linePts: NormPoint[] = [
        { x: m.rect.x, y },
        { x: m.rect.x + m.rect.w, y },
      ];
      const { anyErased, segments } = splitPolylineByPredicate(linePts, shouldErasePoint);
      if (!anyErased) {
        next.push(m);
      } else {
        for (const seg of segments) {
          const minX = seg[0].x;
          const maxX = seg[seg.length - 1].x;
          if (maxX - minX > 0.002) {
            seq += 1;
            next.push({
              ...m,
              id: `${m.id}-part-${seq}`,
              rect: { x: minX, y: m.rect.y, w: maxX - minX, h: m.rect.h },
            });
          }
        }
      }
      continue;
    }

    if (m.tool === "rect" && m.rect) {
      const r = m.rect;
      const perimeter: NormPoint[] = [
        { x: r.x, y: r.y },
        { x: r.x + r.w, y: r.y },
        { x: r.x + r.w, y: r.y + r.h },
        { x: r.x, y: r.y + r.h },
        { x: r.x, y: r.y },
      ];
      const { anyErased, segments } = splitPolylineByPredicate(perimeter, shouldErasePoint);
      if (!anyErased) {
        next.push(m);
      } else {
        for (const seg of segments) {
          seq += 1;
          next.push({
            id: `${m.id}-part-${seq}`,
            page: m.page,
            tool: "pen",
            color: m.color,
            strokeWidth: m.strokeWidth,
            points: seg,
            createdAt: m.createdAt,
          });
        }
      }
      continue;
    }

    if (m.tool === "highlight" && m.rect) {
      // Legacy rect-based highlights: split/remove if overlapping
      const r = m.rect;
      const center = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
      const corners: NormPoint[] = [
        { x: r.x, y: r.y },
        { x: r.x + r.w, y: r.y },
        center,
        { x: r.x, y: r.y + r.h },
        { x: r.x + r.w, y: r.y + r.h },
      ];
      if (!corners.some(shouldErasePoint)) {
        next.push(m);
      }
      continue;
    }

    next.push(m);
  }

  return next;
}

/**
 * Erases only the sub-segments of annotations touched by a freehand eraser brush.
 */
export function eraseMarksWithBrush(
  marks: StudioMarkItem[],
  page: number,
  brushPoints: NormPoint[],
  radiusNorm: number,
): StudioMarkItem[] {
  if (brushPoints.length === 0) return marks;
  const rSq = radiusNorm * radiusNorm;
  return applyPartialErase(
    marks,
    page,
    (pt) => isPointInsideBrush(pt, brushPoints, rSq),
    radiusNorm * 0.5,
  );
}

/**
 * Erases only the sub-segments of annotations falling inside a selected rectangular area.
 */
export function eraseMarksWithRect(
  marks: StudioMarkItem[],
  page: number,
  rect: { x: number; y: number; w: number; h: number },
): StudioMarkItem[] {
  return applyPartialErase(marks, page, (pt) => isPointInsideRect(pt, rect), 0.008);
}

/**
 * Detects the true page/slide background color from the canvas perimeter and
 * knocks out matching background pixels (plus neutral near-white boxes around
 * embedded diagrams) so highlights sit cleanly between ANY background color
 * (white, cream, tinted paper, or dark slides) and the foreground content.
 */
export function detectAndKnockoutPaperBackground(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (width < 4 || height < 4 || rgba.length < width * height * 4) return null;

  // Quantize perimeter pixels (outer 2px ring, sampled) to detect dominant background color
  const buckets = new Map<number, { count: number; sumR: number; sumG: number; sumB: number }>();
  let totalPerimeter = 0;

  const samplePixel = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    if (rgba[idx + 3] < 200) return;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    totalPerimeter += 1;
    const entry = buckets.get(key);
    if (entry) {
      entry.count += 1;
      entry.sumR += r;
      entry.sumG += g;
      entry.sumB += b;
    } else {
      buckets.set(key, { count: 1, sumR: r, sumG: g, sumB: b });
    }
  };

  const stepX = Math.max(1, Math.floor(width / 120));
  const stepY = Math.max(1, Math.floor(height / 120));
  for (let x = 0; x < width; x += stepX) {
    samplePixel(x, 0);
    samplePixel(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    samplePixel(0, y);
    samplePixel(width - 1, y);
  }

  let best: { count: number; sumR: number; sumG: number; sumB: number } | null = null;
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) best = entry;
  }

  let bgR = 255;
  let bgG = 255;
  let bgB = 255;
  let detectedCss: string | null = null;

  if (best && totalPerimeter > 0 && best.count / totalPerimeter >= 0.45) {
    bgR = Math.round(best.sumR / best.count);
    bgG = Math.round(best.sumG / best.count);
    bgB = Math.round(best.sumB / best.count);
    detectedCss = `rgb(${bgR}, ${bgG}, ${bgB})`;
  }

  const isLightPage = (bgR + bgG + bgB) / 3 >= 180;
  const BG_SOFT_DIST = 26;
  const BG_HARD_DIST = 10;

  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) continue;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];

    if (detectedCss) {
      const dist = Math.max(Math.abs(r - bgR), Math.abs(g - bgG), Math.abs(b - bgB));
      if (dist <= BG_HARD_DIST) {
        rgba[i + 3] = 0;
        continue;
      }
      if (dist < BG_SOFT_DIST) {
        const keepRatio = (dist - BG_HARD_DIST) / (BG_SOFT_DIST - BG_HARD_DIST);
        rgba[i + 3] = Math.min(a, Math.round(a * keepRatio));
        continue;
      }
    }

    // Also knock out neutral near-white embedded diagram boxes on light pages
    if (isLightPage) {
      const minCh = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (minCh >= 230) {
        const maxCh = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (maxCh - minCh <= 20) {
          if (minCh >= 248) {
            rgba[i + 3] = 0;
          } else {
            const keepRatio = (248 - minCh) / 18;
            rgba[i + 3] = Math.min(a, Math.round(a * keepRatio));
          }
        }
      }
    }
  }

  return detectedCss;
}

/**
 * Legacy helper kept for direct RGBA white-knockout without dimensions.
 */
export function knockoutNearWhiteBackground(rgba: Uint8ClampedArray): void {
  const WHITE_START = 230;
  const WHITE_END = 248;
  const RANGE = WHITE_END - WHITE_START;

  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) continue;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const minCh = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (minCh < WHITE_START) continue;
    const maxCh = r > g ? (r > b ? r : b) : (g > b ? g : b);
    if (maxCh - minCh > 20) continue;

    if (minCh >= WHITE_END) {
      rgba[i + 3] = 0;
    } else {
      const keepRatio = (WHITE_END - minCh) / RANGE;
      rgba[i + 3] = Math.round(a * keepRatio);
    }
  }
}
