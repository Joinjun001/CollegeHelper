import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { PageKind, PageText } from "../storage/schemas.js";

const execFileAsync = promisify(execFile);

/** 공백을 뺀 글자 수가 이 값 미만이면 그림 위주 페이지로 본다. 실제 자료를 보고 조정한다. */
export const VISUAL_PAGE_CHAR_THRESHOLD = 80;
export const ALLOWED_DPI = [96, 144, 192] as const;
export type Dpi = (typeof ALLOWED_DPI)[number];

const TOOL_TIMEOUT_MS = 60_000;

export async function getPageCount(pdfPath: string): Promise<number> {
  const { stdout } = await execFileAsync("pdfinfo", [pdfPath], { timeout: TOOL_TIMEOUT_MS, encoding: "utf8" });
  const count = Number.parseInt(/^Pages:\s+(\d+)$/m.exec(stdout)?.[1] ?? "", 10);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("PDF 페이지 수를 확인하지 못했습니다.");
  return count;
}

export function normalizePageText(raw: string): string {
  return raw.replace(/\0/g, "").normalize("NFC").replace(/[ \t]+$/gm, "").trim();
}

export function countChars(text: string): number {
  return text.replace(/\s+/g, "").length;
}

export function classifyPage(chars: number, threshold = VISUAL_PAGE_CHAR_THRESHOLD): PageKind {
  if (chars === 0) return "empty";
  return chars < threshold ? "visual" : "text";
}

function toPage(page: number, raw: string): PageText {
  const text = normalizePageText(raw);
  const chars = countChars(text);
  return { page, chars, kind: classifyPage(chars), text };
}

async function pdftotext(pdfPath: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "pdftotext",
    ["-enc", "UTF-8", ...args, pdfPath, "-"],
    { timeout: TOOL_TIMEOUT_MS, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

/**
 * 페이지별 텍스트를 뽑는다.
 * pdftotext는 페이지 사이에 \f를 넣으므로 한 번에 뽑아 나누고,
 * 나눈 개수가 실제 페이지 수와 다르면 페이지마다 따로 뽑는다.
 */
export async function extractPages(pdfPath: string): Promise<PageText[]> {
  const pageCount = await getPageCount(pdfPath);
  const whole = await pdftotext(pdfPath, []);
  const chunks = whole.split("\f");
  // 마지막 페이지 뒤에도 \f가 붙어 빈 조각이 하나 더 생긴다.
  if (chunks.length === pageCount + 1 && chunks[pageCount]?.trim() === "") chunks.pop();
  if (chunks.length === pageCount) return chunks.map((chunk, index) => toPage(index + 1, chunk));

  const pages: PageText[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    pages.push(toPage(page, await pdftotext(pdfPath, ["-f", String(page), "-l", String(page)])));
  }
  return pages;
}

/** 로컬 PDF의 한 페이지를 PNG로 그린다. 브라우저가 필요 없다. */
export async function renderPage(pdfPath: string, page: number, dpi: Dpi): Promise<Buffer> {
  if (!ALLOWED_DPI.includes(dpi)) throw new Error("지원하지 않는 해상도입니다.");
  const pageCount = await getPageCount(pdfPath);
  if (!Number.isSafeInteger(page) || page < 1 || page > pageCount) {
    throw new Error(`페이지 번호는 1부터 ${pageCount} 사이여야 합니다.`);
  }
  const temporaryDir = await mkdtemp(join(tmpdir(), "collegehelper-page-"));
  try {
    const prefix = join(temporaryDir, "page");
    await execFileAsync("pdftocairo", [
      "-png", "-singlefile", "-f", String(page), "-l", String(page), "-r", String(dpi), pdfPath, prefix,
    ], { timeout: TOOL_TIMEOUT_MS });
    return await readFile(`${prefix}.png`);
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
  }
}
