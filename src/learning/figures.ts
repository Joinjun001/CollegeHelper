import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

import type { FigureRegion } from "./cache.js";

export const FigureMethod = "pdfjs-box-cluster-v1";
const MaxFigurePages = 150;
const MaxShapesPerPage = 1500;
type Matrix = [number, number, number, number, number, number];
interface Box { left: number; top: number; right: number; bottom: number }
interface Graphics { width: number; height: number; shapes: Box[]; images: Box[]; text: Box[] }
export interface PageFigure { figure: boolean; region: FigureRegion | null }

const drawOps = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const imageOps = new Set<number>([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

export async function findPageFigures(pdfPath: string, expectedPages: number): Promise<(PageFigure | null)[]> {
  const task = getDocument({
    data: new Uint8Array(await readFile(pdfPath)), verbosity: 0,
    cMapUrl: `${join(root, "cmaps")}/`, cMapPacked: true, standardFontDataUrl: `${join(root, "standard_fonts")}/`,
    wasmUrl: `${join(root, "wasm")}/`, disableFontFace: true, useSystemFonts: false,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages !== expectedPages) return [];
    const pages: Graphics[] = [];
    for (let index = 1; index <= Math.min(MaxFigurePages, pdf.numPages); index += 1) {
      const page = await pdf.getPage(index);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const [operators, text] = await Promise.all([page.getOperatorList(), page.getTextContent()]);
        const graphics: Graphics = { width: viewport.width, height: viewport.height, shapes: [], images: [], text: [] };
        const base = matrix(viewport.transform);
        if (!base) return [];
        let transform = base;
        const stack: Matrix[] = [];
        operators.fnArray.forEach((op, i) => {
          const args = operators.argsArray[i] as unknown[] | null;
          if (op === OPS.save || op === OPS.paintFormXObjectBegin) stack.push(transform);
          if (op === OPS.restore || op === OPS.paintFormXObjectEnd) transform = stack.pop() ?? base;
          if (op === OPS.transform || op === OPS.paintFormXObjectBegin) {
            const next = matrix(op === OPS.transform ? args : args?.[0]);
            if (next) transform = multiply(transform, next);
          }
          if (op === OPS.constructPath && drawOps.has(args?.[0] as number) && graphics.shapes.length < MaxShapesPerPage) {
            const bounds = Array.from((args?.[2] ?? []) as ArrayLike<number>).slice(0, 4);
            if (bounds.length === 4 && bounds.every(Number.isFinite)) graphics.shapes.push(box(transform, bounds[0]!, bounds[1]!, bounds[2]!, bounds[3]!));
          }
          if (imageOps.has(op) && graphics.images.length < MaxShapesPerPage) graphics.images.push(box(transform, 0, 0, 1, 1));
        });
        for (const item of text.items) {
          if (!("str" in item) || !item.str.trim()) continue;
          const x = item.transform[4] as number;
          const y = item.transform[5] as number;
          graphics.text.push(box(base, x, y - item.height * 0.2, x + item.width, y + item.height * 0.8));
        }
        pages.push(graphics);
      } finally { page.cleanup(); }
    }
    return detectRegions(pages);
  } finally { await task.destroy(); }
}

function matrix(value: unknown): Matrix | null {
  if (!value || typeof value !== "object") return null;
  const parts = Array.from(value as ArrayLike<unknown>);
  return parts.length === 6 && parts.every((part) => typeof part === "number" && Number.isFinite(part)) ? parts as Matrix : null;
}

function multiply([a, b, c, d, x, y]: Matrix, [e, f, g, h, u, v]: Matrix): Matrix {
  return [a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h, a * u + c * v + x, b * u + d * v + y];
}

function box([a, b, c, d, x, y]: Matrix, x0: number, y0: number, x1: number, y1: number): Box {
  const corners = [[x0, y0], [x0, y1], [x1, y0], [x1, y1]] as const;
  const xs = corners.map(([u, v]) => a * u + c * v + x);
  const ys = corners.map(([u, v]) => b * u + d * v + y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

function width(b: Box): number { return Math.max(0, b.right - b.left); }
function height(b: Box): number { return Math.max(0, b.bottom - b.top); }
function area(b: Box): number { return width(b) * height(b); }
function extent(a: Box, b: Box): Box {
  return { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
}
function intersection(a: Box, b: Box): Box {
  return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
}

function key(kind: string, b: Box): string {
  return `${kind}:${[b.left, b.top, b.right, b.bottom].map((v) => Math.round(v / 2)).join(",")}`;
}

// Repeated slide furniture is ignored before clustering. Coordinates are in the rotated page viewport.
export function detectRegions(pages: Graphics[]): PageFigure[] {
  const repeated = new Map<string, number>();
  if (pages.length >= 4) {
    for (const page of pages) {
      for (const k of new Set([...page.shapes.map((b) => key("shape", b)), ...page.images.map((b) => key("image", b))])) {
        repeated.set(k, (repeated.get(k) ?? 0) + 1);
      }
    }
  }
  const isTemplate = (kind: string, b: Box) => (repeated.get(key(kind, b)) ?? 0) >= Math.max(2, Math.ceil(pages.length / 2));
  return pages.map((page) => {
    if (page.width <= 0 || page.height <= 0) return { figure: false, region: null };
    const background = (b: Box) => width(b) >= page.width * 0.95 && height(b) >= page.height * 0.95;
    const shapes = new Map<string, Box>();
    for (const b of page.shapes) {
      if (isTemplate("shape", b) || background(b) || width(b) < 4 && height(b) < 4) continue;
      shapes.set(key("shape", b), b);
    }
    const all = [...shapes.values()];
    const rule = (b: Box) => height(b) <= 2 && width(b) >= page.width * 0.3;
    const candidates = all.filter((b) => !rule(b) || all.some((other) => !rule(other) && near(b, other, 2)));
    const diagrams = cluster(candidates).filter(({ bounds: b, count }) => {
      const w = width(b), h = height(b), size = area(b);
      if (w < 16 || h < 12 || size < 750 || background(b) || Math.max(w, h) > 20 * Math.min(w, h)) return false;
      const textArea = page.text.reduce((sum, word) => sum + area(intersection(b, word)), 0);
      return count > 1 ? textArea / size <= 0.55 : size >= 5000 && textArea === 0;
    }).map(({ bounds }) => bounds);
    const images = page.images.filter((b) => !isTemplate("image", b) && area(b) >= page.width * page.height * 0.02);
    const best = [...diagrams, ...images].sort((a, b) => area(b) - area(a))[0];
    if (!best) return { figure: false, region: null };
    const pad = 12;
    const bounds = intersection({ left: best.left - pad, top: best.top - pad, right: best.right + pad, bottom: best.bottom + pad },
      { left: 0, top: 0, right: page.width, bottom: page.height });
    const ratio = area(bounds) / (page.width * page.height);
    return { figure: true, region: ratio > 0 && ratio < 0.8 ? {
      x: bounds.left / page.width, y: bounds.top / page.height, width: width(bounds) / page.width, height: height(bounds) / page.height,
    } : null };
  });
}

function near(a: Box, b: Box, gap: number): boolean {
  return Math.max(a.left, b.left) - Math.min(a.right, b.right) <= gap
    && Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom) <= gap;
}

function cluster(boxes: Box[]): { bounds: Box; count: number }[] {
  const parents = boxes.map((_, i) => i);
  function find(i: number): number {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]!]!;
      i = parents[i]!;
    }
    return i;
  }
  boxes.forEach((a, i) => {
    for (let j = i + 1; j < boxes.length; j += 1) if (near(a, boxes[j]!, 10)) parents[find(j)] = find(i);
  });
  const groups = new Map<number, { bounds: Box; count: number }>();
  boxes.forEach((b, i) => {
    const id = find(i);
    const current = groups.get(id);
    groups.set(id, current ? { bounds: extent(current.bounds, b), count: current.count + 1 } : { bounds: b, count: 1 });
  });
  return [...groups.values()];
}
