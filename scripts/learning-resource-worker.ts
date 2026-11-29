import { execFile } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { chromium } from "playwright";
import { z } from "zod";

import { CanvasClient } from "../src/canvas/client.js";
import { loadConfig } from "../src/config.js";
import { LtiError, LtiResourceFetcher, StaticBrowserProvider } from "../src/learning/lti.js";

/**
 * 홈서버 모드용 학습자료 워커. LTI 접근은 src/learning/lti.ts를 공유하고,
 * 이 파일은 HTTP 엔드포인트와 홈서버 모드의 캐시 정책(텍스트만 보관, 원본 PDF 삭제)만 담당한다.
 */

const execFileAsync = promisify(execFile);
const IdSchema = z.string().regex(/^\d+$/);
const LocatorSchema = z.string().regex(/^(course-resource|module-item):\d+$/);

type Location = "course_resource" | "module_item";
interface CachedText {
  courseId: string;
  resourceLocator: string;
  location: Location;
  resourceId: string | null;
  moduleItemId: string | null;
  title: string;
  text: string;
  cachedAt: string;
}
interface PageImageResult {
  courseId: string;
  resourceLocator: string;
  title: string;
  page: number;
  pageCount: number;
  dpi: number;
  mimeType: "image/png";
  imageData: string;
  byteLength: number;
  cached: boolean;
}

const pageImageCache = new Map<string, { expiresAt: number; value: Omit<PageImageResult, "cached"> }>();
const pageImageCacheTtlMs = 10 * 60_000;
const pageImageCacheMaxEntries = 24;

const config = loadConfig();
const port = Number.parseInt(process.env["LEARNING_RESOURCE_WORKER_PORT"] ?? "3200", 10);
const cacheDir = process.env["LEARNING_RESOURCE_CACHE_DIR"] ?? "/data";
const client = new CanvasClient({
  baseUrl: config.canvasBaseUrl,
  accessToken: config.canvasAccessToken,
  timeoutMs: config.requestTimeoutMs,
});
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const fetcher = new LtiResourceFetcher(client, config.canvasBaseUrl, new StaticBrowserProvider(browser), config.auditMaxPages);
await mkdir(cacheDir, { recursive: true, mode: 0o700 });

const server = createServer((request, response) => {
  void handleRequest(request.method ?? "GET", request.url ?? "/")
    .then((body) => sendJson(response, 200, body))
    .catch((error: unknown) => {
      const status = error instanceof WorkerError || error instanceof LtiError ? error.status : 500;
      sendJson(response, status, { error: status === 404 ? "not_found" : "learning_resource_unavailable" });
    });
});
server.listen(port, "0.0.0.0", () => process.stderr.write(`Learning resource worker listening on port ${port}\n`));

async function handleRequest(method: string, rawUrl: string): Promise<object> {
  if (method !== "GET") throw new WorkerError(405);
  const url = new URL(rawUrl, "http://localhost");
  if (url.pathname === "/healthz") return { status: "ok" };
  const listMatch = /^\/courses\/(\d+)\/resources$/.exec(url.pathname);
  if (listMatch?.[1]) {
    const courseId = IdSchema.parse(listMatch[1]);
    const resources = await fetcher.listResources(courseId);
    return {
      courseId,
      // 원본 항목(raw)은 MCP 응답에 내보내지 않는다.
      resources: await Promise.all(resources.map(async (resource) => {
        const publicFields: Partial<typeof resource> = { ...resource };
        delete publicFields.raw;
        return { ...publicFields, cached: await readCachedText(courseId, resource.resourceLocator) !== null };
      })),
    };
  }
  const pageImageMatch = /^\/courses\/(\d+)\/resources\/page-image$/.exec(url.pathname);
  if (pageImageMatch?.[1]) {
    const courseId = IdSchema.parse(pageImageMatch[1]);
    const locator = LocatorSchema.parse(url.searchParams.get("locator"));
    const page = z.coerce.number().int().min(1).max(10_000).parse(url.searchParams.get("page"));
    const dpi = z.coerce.number().refine((value) => [96, 144, 192].includes(value)).default(144)
      .parse(url.searchParams.get("dpi") ?? undefined);
    return await renderPageImage(courseId, locator, page, dpi);
  }
  const legacyMatch = /^\/courses\/(\d+)\/resources\/(\d+)\/text$/.exec(url.pathname);
  const locatorMatch = /^\/courses\/(\d+)\/resources\/text$/.exec(url.pathname);
  const courseIdValue = legacyMatch?.[1] ?? locatorMatch?.[1];
  if (!courseIdValue) throw new WorkerError(404);
  const courseId = IdSchema.parse(courseIdValue);
  const locator = legacyMatch?.[2]
    ? `course-resource:${IdSchema.parse(legacyMatch[2])}`
    : LocatorSchema.parse(url.searchParams.get("locator"));
  const offset = z.coerce.number().int().min(0).default(0).parse(url.searchParams.get("offset") ?? undefined);
  const maxChars = z.coerce.number().int().min(1_000).max(20_000).default(12_000).parse(url.searchParams.get("maxChars") ?? undefined);
  const cached = await readCachedText(courseId, locator) ?? await downloadAndExtract(courseId, locator);
  const text = cached.text.slice(offset, offset + maxChars);
  return {
    courseId,
    resourceLocator: cached.resourceLocator,
    location: cached.location,
    resourceId: cached.resourceId,
    moduleItemId: cached.moduleItemId,
    title: cached.title,
    text,
    offset,
    nextOffset: offset + text.length < cached.text.length ? offset + text.length : null,
    totalChars: cached.text.length,
    cachedAt: cached.cachedAt,
  };
}

async function renderPageImage(courseId: string, locator: string, page: number, dpi: number): Promise<PageImageResult> {
  const cacheKey = `${courseId}:${locator}:${page}:${dpi}`;
  const cached = readCachedPageImage(cacheKey);
  if (cached) return { ...cached, cached: true };
  const { resource, bytes } = await fetcher.downloadPdf(courseId, locator);
  const temporaryDir = await mkdtemp(join(tmpdir(), "college-helper-page-"));
  try {
    const pdfPath = join(temporaryDir, "source.pdf");
    const imagePrefix = join(temporaryDir, "page");
    const imagePath = `${imagePrefix}.png`;
    await writeFile(pdfPath, bytes, { mode: 0o600 });
    const { stdout } = await execFileAsync("pdfinfo", [pdfPath], { timeout: 30_000, encoding: "utf8" });
    const pageCount = Number.parseInt(/^Pages:\s+(\d+)$/m.exec(stdout)?.[1] ?? "", 10);
    if (!Number.isSafeInteger(pageCount) || pageCount < 1 || page > pageCount) throw new WorkerError(422);
    await execFileAsync("pdftocairo", [
      "-png", "-singlefile", "-f", String(page), "-l", String(page), "-r", String(dpi), pdfPath, imagePrefix,
    ], { timeout: 60_000 });
    const image = await readFile(imagePath);
    const value: Omit<PageImageResult, "cached"> = {
      courseId,
      resourceLocator: locator,
      title: resource.title,
      page,
      pageCount,
      dpi,
      mimeType: "image/png",
      imageData: image.toString("base64"),
      byteLength: image.length,
    };
    writeCachedPageImage(cacheKey, value);
    return { ...value, cached: false };
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
  }
}

async function downloadAndExtract(courseId: string, locator: string): Promise<CachedText> {
  const { resource, bytes } = await fetcher.downloadPdf(courseId, locator);
  const temporaryDir = await mkdtemp(join(tmpdir(), "college-helper-"));
  try {
    const pdfPath = join(temporaryDir, "source.pdf");
    const textPath = join(temporaryDir, "source.txt");
    await writeFile(pdfPath, bytes, { mode: 0o600 });
    await execFileAsync("pdftotext", ["-layout", "-enc", "UTF-8", pdfPath, textPath], { timeout: 60_000 });
    const text = (await readFile(textPath, "utf8")).replace(/\0/g, "").trim();
    if (!text) throw new WorkerError(422);
    const value: CachedText = {
      courseId,
      resourceLocator: locator,
      location: resource.location,
      resourceId: resource.resourceId,
      moduleItemId: resource.moduleItemId,
      title: resource.title,
      text,
      cachedAt: new Date().toISOString(),
    };
    await writeCachedText(value);
    return value;
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
  }
}

function cachePath(courseId: string, locator: string): string {
  const [kind, id] = LocatorSchema.parse(locator).split(":") as [string, string];
  return join(cacheDir, `course-${courseId}`, kind === "course-resource" ? `resource-${id}.json` : `module-item-${id}.json`);
}
function readCachedPageImage(cacheKey: string): Omit<PageImageResult, "cached"> | null {
  const now = Date.now();
  for (const [key, entry] of pageImageCache) {
    if (entry.expiresAt <= now) pageImageCache.delete(key);
  }
  return pageImageCache.get(cacheKey)?.value ?? null;
}
function writeCachedPageImage(cacheKey: string, value: Omit<PageImageResult, "cached">): void {
  pageImageCache.delete(cacheKey);
  pageImageCache.set(cacheKey, { expiresAt: Date.now() + pageImageCacheTtlMs, value });
  while (pageImageCache.size > pageImageCacheMaxEntries) {
    const oldestKey = pageImageCache.keys().next().value;
    if (!oldestKey) break;
    pageImageCache.delete(oldestKey);
  }
}
async function readCachedText(courseId: string, locator: string): Promise<CachedText | null> {
  try {
    const raw = JSON.parse(await readFile(cachePath(courseId, locator), "utf8")) as unknown;
    const current = z.object({
      courseId: IdSchema,
      resourceLocator: LocatorSchema,
      location: z.enum(["course_resource", "module_item"]),
      resourceId: IdSchema.nullable(),
      moduleItemId: IdSchema.nullable(),
      title: z.string(), text: z.string(), cachedAt: z.string().datetime({ offset: true }),
    }).safeParse(raw);
    if (current.success) return current.data;
    const legacy = z.object({
      courseId: IdSchema, resourceId: IdSchema, title: z.string(), text: z.string(), cachedAt: z.string().datetime({ offset: true }),
    }).parse(raw);
    if (locator !== `course-resource:${legacy.resourceId}`) return null;
    return { ...legacy, resourceLocator: locator, location: "course_resource", moduleItemId: null };
  } catch { return null; }
}
async function writeCachedText(value: CachedText): Promise<void> {
  const directory = join(cacheDir, `course-${value.courseId}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = cachePath(value.courseId, value.resourceLocator);
  await writeFile(`${target}.tmp`, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  await rename(`${target}.tmp`, target);
}
function sendJson(response: ServerResponse, status: number, value: object): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
class WorkerError extends Error {
  constructor(readonly status: number) { super(`worker status ${status}`); }
}
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await browser.close();
}
process.once("SIGINT", () => { void shutdown().finally(() => process.exit(0)); });
process.once("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });
