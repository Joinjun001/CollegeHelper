import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";

import type { Pages } from "./cache.js";
import { FigureMethod, findPageFigures } from "./figures.js";

const exec = promisify(execFile);
const PdfTimeout = 45_000;

export async function extractPages(pdfPath: string, textPath: string): Promise<Pages> {
  const [{ stdout: info }] = await Promise.all([
    exec("pdfinfo", [pdfPath], { timeout: PdfTimeout }),
    exec("pdftotext", ["-layout", "-enc", "UTF-8", pdfPath, textPath], { timeout: PdfTimeout }),
  ]);
  const count = Number(/^Pages:\s+(\d+)$/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > 2_000) throw new Error("Unsupported PDF page count");
  if ((await stat(textPath)).size > 32 * 1024 * 1024) throw new Error("PDF text too large");
  const raw = (await readFile(textPath, "utf8")).replace(/\0/g, "");
  const texts = raw.split("\f");
  if (texts.length === count + 1 && !texts.at(-1)?.trim()) texts.pop();
  if (texts.length !== count) throw new Error("PDF page boundaries could not be read");
  return await addFigures(pdfPath, texts);
}

export async function addFigures(pdfPath: string, texts: readonly string[]): Promise<Pages> {
  const detected = await findPageFigures(pdfPath, texts.length).catch(() => []);
  return {
    version: 1, extractor: "poppler-layout-v1", figureMethod: FigureMethod,
    pages: texts.map((text, i) => ({
      text, figure: detected[i]?.figure === true || text.replace(/\s/g, "").length < 80,
      region: detected[i]?.region ?? null,
    })),
  };
}

export async function renderPage(pdfPath: string, imagePrefix: string, page: number, dpi: number): Promise<Buffer> {
  const range = ["-f", String(page), "-l", String(page)];
  const { stdout } = await exec("pdfinfo", [...range, "-box", pdfPath], { timeout: PdfTimeout });
  const crop = /^Page\s+\d+\s+CropBox:\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)/m.exec(stdout);
  if (!crop) throw new Error("PDF page dimensions could not be read");
  const pixels = Math.max(Math.abs(Number(crop[3]) - Number(crop[1])), Math.abs(Number(crop[4]) - Number(crop[2]))) * dpi / 72;
  const scale = pixels > 3200 ? ["-scale-to", "3200"] : ["-r", String(dpi)];
  await exec("pdftocairo", ["-png", "-cropbox", "-singlefile", ...range, ...scale, pdfPath, imagePrefix], { timeout: PdfTimeout });
  const result = await readFile(`${imagePrefix}.png`);
  if (result.byteLength === 0 || result.byteLength > 8 * 1024 * 1024) throw new Error("PDF image too large");
  return result;
}
