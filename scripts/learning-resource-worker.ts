import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import { z } from "zod";

import { CanvasClient } from "../src/canvas/client.js";
import { loadConfig } from "../src/config.js";
import { isMediaModule, newReadOnlyContext } from "../src/learning/browser-policy.js";
import { Id, Listing, Locator, Lock, MaterialCache, ModuleChecks, type Material, type Resource, type FigureRegion, readJson, writeJson } from "../src/learning/cache.js";
import { FigureMethod } from "../src/learning/figures.js";
import { addFigures, extractPages, renderPage } from "../src/learning/pdf.js";

const CourseResourceSchema = z.object({
  resource_id: z.union([z.string(), z.number()]).transform(String).pipe(Id),
  title: z.string().min(1),
  position: z.number().int().nullable().optional(),
  published: z.boolean().nullable().optional(),
  commons_content: z.object({
    content_type: z.string().nullable().optional(),
    file_name: z.string().nullable().optional(),
    content_id: z.union([z.string(), z.number()]).transform(String).nullable().optional(),
  }).passthrough().optional(),
}).passthrough();
const ModuleSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(Id),
  name: z.string().min(1),
  position: z.number().int().optional(),
}).passthrough();
const ModuleItemSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(Id),
  module_id: z.union([z.string(), z.number()]).transform(String).pipe(Id),
  title: z.string().min(1),
  type: z.string(),
  position: z.number().int().optional(),
}).passthrough();

interface ModuleCandidate {
  moduleId: string;
  moduleItemId: string;
  moduleName: string;
  title: string;
  position: number | null;
  modulePosition: number | null;
  fingerprint: string;
  media: boolean;
}
interface ResourceSession {
  context: BrowserContext;
  page: Page;
  resource: Resource;
  pdfResponse?: Response;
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
  stale: boolean;
  figureRegion: FigureRegion | null;
}

const pageImageCache = new Map<string, { expiresAt: number; value: Omit<PageImageResult, "cached"> }>();
const pageImageCacheTtlMs = 10 * 60_000;
const pageImageCacheMaxEntries = 24;
const MaxPdfBytes = 75 * 1024 * 1024;
const ListingTtl = 30 * 60_000;
const IncompleteListingTtl = 90_000;
const NegativeTtl = 7 * 24 * 60 * 60_000;
const UnknownTtl = 10 * 60_000;
const RefreshRetryTtl = 10 * 60_000;
const listingLock = new Lock<string>();
const materialBuildLock = new Lock<number>();
const refreshFailures = new Map<string, number>();

const config = loadConfig();
const port = Number.parseInt(process.env["LEARNING_RESOURCE_WORKER_PORT"] ?? "3200", 10);
const cacheDir = process.env["LEARNING_RESOURCE_CACHE_DIR"] ?? "/data";
const cache = new MaterialCache(cacheDir,
  z.coerce.number().int().min(128).max(20_480).parse(process.env["LEARNING_RESOURCE_PDF_CACHE_MAX_MIB"] ?? 2_048) * 1024 ** 2,
  z.coerce.number().int().min(1).max(365).parse(process.env["LEARNING_RESOURCE_PDF_CACHE_RETENTION_DAYS"] ?? 30) * 24 * 60 * 60_000,
);
const client = new CanvasClient({
  baseUrl: config.canvasBaseUrl,
  accessToken: config.canvasAccessToken,
  timeoutMs: config.requestTimeoutMs,
});
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
await mkdir(cacheDir, { recursive: true, mode: 0o700 });

const server = createServer((request, response) => {
  void handleRequest(request.method ?? "GET", request.url ?? "/", browser)
    .then((body) => sendJson(response, 200, body))
    .catch((error: unknown) => {
      const status = error instanceof WorkerError ? error.status : error instanceof z.ZodError ? 400 : 500;
      sendJson(response, status, { error: status === 404 ? "not_found" : status === 422 ? "invalid_page_range" : "learning_resource_unavailable" });
    });
});
server.listen(port, "0.0.0.0", () => process.stderr.write(`Learning resource worker listening on port ${port}\n`));

async function handleRequest(method: string, rawUrl: string, activeBrowser: Browser): Promise<object> {
  if (method !== "GET") throw new WorkerError(405);
  const url = new URL(rawUrl, "http://localhost");
  if (url.pathname === "/healthz") return { status: "ok" };
  await cache.maintain();
  const listMatch = /^\/courses\/(\d+)\/resources$/.exec(url.pathname);
  if (listMatch?.[1]) {
    const courseId = Id.parse(listMatch[1]);
    const listing = await loadResourceList(activeBrowser, courseId, url.searchParams.get("refresh") === "true");
    return {
      courseId, listedAt: listing.listedAt, complete: listing.complete,
      resources: await Promise.all(listing.resources.map(async ({ contentId, ...resource }) => {
        const meta = await cache.readMeta(courseId, resource.resourceLocator);
        const legacy = !meta && await cache.readLegacy(courseId, resource.resourceLocator);
        return { ...resource, cached: Boolean(meta || legacy),
          cacheStatus: meta ? (contentId && meta.resource.contentId !== contentId ? "stale" : "cached") : legacy ? "text_only" : "not_cached" };
      })),
    };
  }
  const pagesMatch = /^\/courses\/(\d+)\/resources\/pages$/.exec(url.pathname);
  if (pagesMatch?.[1]) {
    const courseId = Id.parse(pagesMatch[1]);
    const locator = Locator.parse(url.searchParams.get("locator"));
    const firstPage = z.coerce.number().int().min(1).max(2_000).parse(url.searchParams.get("firstPage"));
    const lastPage = z.coerce.number().int().min(firstPage).max(2_000).parse(url.searchParams.get("lastPage") ?? Math.min(firstPage + 4, 2_000));
    return cache.withResource(courseId, locator, async () => {
      const material = await ensureMaterial(activeBrowser, courseId, locator, url.searchParams.get("refresh") === "true");
      return readPages(courseId, material, firstPage, lastPage);
    });
  }
  const pageImageMatch = /^\/courses\/(\d+)\/resources\/page-image$/.exec(url.pathname);
  if (pageImageMatch?.[1]) {
    const courseId = Id.parse(pageImageMatch[1]);
    const locator = Locator.parse(url.searchParams.get("locator"));
    const page = z.coerce.number().int().min(1).max(10_000).parse(url.searchParams.get("page"));
    const dpi = z.coerce.number().refine((value) => [96, 144, 192].includes(value)).default(144)
      .parse(url.searchParams.get("dpi") ?? undefined);
    return cache.withResource(courseId, locator, () => renderPageImage(activeBrowser, courseId, locator, page, dpi));
  }
  const legacyMatch = /^\/courses\/(\d+)\/resources\/(\d+)\/text$/.exec(url.pathname);
  const locatorMatch = /^\/courses\/(\d+)\/resources\/text$/.exec(url.pathname);
  const courseIdValue = legacyMatch?.[1] ?? locatorMatch?.[1];
  if (!courseIdValue) throw new WorkerError(404);
  const courseId = Id.parse(courseIdValue);
  const locator = legacyMatch?.[2]
    ? `course-resource:${Id.parse(legacyMatch[2])}`
    : Locator.parse(url.searchParams.get("locator"));
  const offset = z.coerce.number().int().min(0).default(0).parse(url.searchParams.get("offset") ?? undefined);
  const maxChars = z.coerce.number().int().min(1_000).max(20_000).default(12_000).parse(url.searchParams.get("maxChars") ?? undefined);
  return cache.withResource(courseId, locator, async () => {
    const current = await cache.read(courseId, locator);
    const legacy = current ? null : await cache.readLegacy(courseId, locator);
    const material = legacy ? null : await ensureMaterial(activeBrowser, courseId, locator, false, current);
    const fullText = material ? material.pages.pages.map(({ text }) => text).join("\f").trim() : legacy?.text ?? "";
    const item = material?.meta.resource ?? legacy!;
    const text = fullText.slice(offset, offset + maxChars);
    return {
      courseId, resourceLocator: locator, location: item.location, resourceId: item.resourceId, moduleItemId: item.moduleItemId,
      title: item.title, text, offset, nextOffset: offset + text.length < fullText.length ? offset + text.length : null,
      totalChars: fullText.length, cachedAt: material?.meta.cachedAt ?? legacy!.cachedAt, stale: material?.stale ?? false,
    };
  });
}

async function renderPageImage(
  activeBrowser: Browser, courseId: string, locator: string, page: number, dpi: number,
): Promise<PageImageResult> {
  const material = await ensureMaterial(activeBrowser, courseId, locator, false);
  const data = material.pages.pages[page - 1];
  if (!data) throw new WorkerError(422);
  const cacheKey = [courseId, locator, material.meta.generation, page, dpi].join(":");
  const cached = readCachedPageImage(cacheKey);
  const stale = material.stale ?? false;
  if (cached) return { ...cached, cached: true, stale };
  const temporaryDir = await mkdtemp(join(tmpdir(), "college-helper-page-"));
  try {
    const image = await renderPage(material.pdfPath, join(temporaryDir, "page"), page, dpi);
    const value: Omit<PageImageResult, "cached"> = {
      courseId, resourceLocator: locator, title: material.meta.resource.title, page,
      pageCount: material.pages.pages.length, dpi, mimeType: "image/png",
      imageData: image.toString("base64"), byteLength: image.length, stale, figureRegion: data.region,
    };
    writeCachedPageImage(cacheKey, value);
    return { ...value, cached: false };
  } finally { await rm(temporaryDir, { recursive: true, force: true }); }
}

function readPages(courseId: string, material: Material, firstPage: number, lastPage: number) {
  const allPages = material.pages.pages;
  if (firstPage > allPages.length) throw new WorkerError(422);
  const pages = [];
  let remainingChars = 20_000;
  for (let page = firstPage; page <= Math.min(lastPage, firstPage + 9, allPages.length); page += 1) {
    const info = allPages[page - 1]!;
    const text = info.text.trim();
    if (pages.length > 0 && text.length > remainingChars) break;
    pages.push({ page, text: text.slice(0, remainingChars), figure: info.figure, hasFigurePreview: info.region !== null, truncated: text.length > remainingChars });
    remainingChars -= Math.min(remainingChars, text.length);
  }
  const cursor = firstPage + pages.length;
  return {
    courseId, resourceLocator: material.meta.resource.resourceLocator, title: material.meta.resource.title,
    pageCount: allPages.length, pages, figurePages: pages.filter(({ figure }) => figure).map(({ page }) => page),
    nextPage: cursor <= Math.min(lastPage, allPages.length) ? cursor : null,
    cachedAt: material.meta.cachedAt, stale: material.stale ?? false, figureMethod: material.pages.figureMethod,
  };
}

async function readListing(courseId: string) {
  return readJson(join(cache.courseDir(courseId), "materials.json"), Listing);
}

async function loadResourceList(activeBrowser: Browser, courseId: string, refresh: boolean) {
  return listingLock.run(courseId, async () => {
    const previous = await readListing(courseId);
    const now = Date.now();
    if (!refresh && previous && now - Date.parse(previous.listedAt) < (previous.complete ? ListingTtl : IncompleteListingTtl)) return previous;
    const [courseResources, candidates] = await Promise.all([
      openCourseResources(activeBrowser, courseId).then(async (session) => {
        await session.context.close();
        return session.resources;
      }).catch((error: unknown) => {
        if (error instanceof WorkerError && error.status === 404) return [];
        throw error;
      }),
      loadModuleCandidates(courseId),
    ]).catch((error: unknown) => {
      if (!previous) throw error;
      return [null, null] as const;
    });
    if (!courseResources || !candidates) return { ...previous!, complete: false };
    const checksPath = join(cache.courseDir(courseId), "module-items.json");
    const known = (await readJson(checksPath, ModuleChecks))?.items ?? {};
    const checks: z.infer<typeof ModuleChecks>["items"] = {};
    const modules = await mapConcurrent(candidates, 3, async (candidate) => {
      const id = candidate.moduleItemId;
      const record = known[id];
      function checked(kind: "pdf" | "not_pdf" | "unknown") {
        checks[id] = { kind, fingerprint: candidate.fingerprint, checkedAt: new Date(now).toISOString() };
        return kind === "pdf" ? moduleResource(candidate) : null;
      }
      if (candidate.media) return checked("not_pdf");
      const wasPdf = previous?.resources.some(({ resourceLocator }) => resourceLocator === "module-item:" + id);
      if (record && record.fingerprint === candidate.fingerprint && !refresh
        && now - Date.parse(record.checkedAt) < (record.kind === "unknown" ? UnknownTtl : NegativeTtl)) {
        checks[id] = record;
        return record.kind === "pdf" || wasPdf ? moduleResource(candidate) : null;
      }
      const session = await openModulePdf(activeBrowser, courseId, candidate, 12_000).catch(() => null);
      if (!session) {
        checked("unknown");
        // A transient LTI timeout must not hide a previously recognized PDF.
        return record?.kind === "pdf" || wasPdf
          ? moduleResource(candidate) : null;
      }
      await session.context.close();
      return checked("pdf");
    });
    const listing = {
      version: 1 as const, listedAt: new Date().toISOString(),
      complete: Object.values(checks).every(({ kind }) => kind !== "unknown"),
      resources: [...courseResources, ...modules.filter((item): item is Resource => item !== null)].sort(compareResources),
    };
    await writeJson(checksPath, { version: 1, items: checks });
    await writeJson(join(cache.courseDir(courseId), "materials.json"), listing);
    return listing;
  });
}

async function ensureMaterial(
  activeBrowser: Browser, courseId: string, locator: string, refresh: boolean,
  current?: Material | null,
): Promise<Material> {
  const cached = current === undefined ? await cache.read(courseId, locator) : current;
  const listing = await readListing(courseId);
  const known = listing?.resources.find((resource) => resource.resourceLocator === locator);
  if (!known && listing?.complete && Date.now() - Date.parse(listing.listedAt) < ListingTtl && !refresh) throw new WorkerError(404);
  const changed = Boolean(known?.contentId && cached?.meta.resource.contentId !== known.contentId);
  if (cached && !refresh && !changed) {
    if (cached.pages.figureMethod !== FigureMethod) {
      const pages = await materialBuildLock.run(0, () => addFigures(cached.pdfPath, cached.pages.pages.map(({ text }) => text)));
      await writeJson(join(dirname(cached.pdfPath), "pages.json"), pages);
      return { ...cached, pages };
    }
    return cached;
  }
  const key = courseId + ":" + locator;
  if (cached && !refresh && Date.now() - (refreshFailures.get(key) ?? 0) < RefreshRetryTtl) return { ...cached, stale: true };
  try {
    const saved = await materialBuildLock.run(0, () => downloadAndExtract(activeBrowser, courseId, locator));
    refreshFailures.delete(key);
    return saved;
  } catch (error) {
    if (!cached || (error instanceof WorkerError && error.status === 404)) throw error;
    const now = Date.now();
    for (const [id, time] of refreshFailures) if (now - time >= RefreshRetryTtl) refreshFailures.delete(id);
    refreshFailures.set(key, now);
    return { ...cached, stale: true };
  }
}

async function downloadAndExtract(activeBrowser: Browser, courseId: string, locator: string): Promise<Material> {
  const temporaryDir = await mkdtemp(join(tmpdir(), "college-helper-"));
  try {
    const session = await openResource(activeBrowser, courseId, locator);
    let pdf: Buffer;
    try {
      const pdfResponse = session.pdfResponse ?? await clickAndWaitForPdf(session);
      const pdfUrl = new URL(pdfResponse.url());
      if (!isAllowedPdf(pdfUrl)) throw new WorkerError(502);
      const download = await session.context.request.get(pdfUrl.toString(), { failOnStatusCode: false, timeout: 60_000, maxRedirects: 0 });
      try {
        const headers = download.headers();
        if (download.status() !== 200 || !headers["content-type"]?.toLowerCase().startsWith("application/pdf")
          || Number(headers["content-length"]) > MaxPdfBytes) throw new WorkerError(502);
        pdf = await download.body();
        if (pdf.length === 0 || pdf.length > MaxPdfBytes || pdf.subarray(0, 5).toString("ascii") !== "%PDF-") throw new WorkerError(502);
      } finally { await download.dispose(); }
    } finally { await session.context.close(); }
    const pdfPath = join(temporaryDir, "source.pdf");
    await writeFile(pdfPath, pdf, { mode: 0o600 });
    const pages = await extractPages(pdfPath, join(temporaryDir, "source.txt"));
    return await cache.save(courseId, session.resource, pdf, createHash("sha256").update(pdf).digest("hex"), pages);
  } finally { await rm(temporaryDir, { recursive: true, force: true }); }
}

async function openResource(activeBrowser: Browser, courseId: string, locator: string): Promise<ResourceSession> {
  const [kind, id] = Locator.parse(locator).split(":") as [string, string];
  if (kind === "course-resource") {
    const session = await openCourseResources(activeBrowser, courseId);
    const resource = session.resources.find((item) => item.resourceId === id);
    if (!resource) {
      await session.context.close();
      throw new WorkerError(404);
    }
    return { context: session.context, page: session.page, resource };
  }
  const candidate = (await loadModuleCandidates(courseId)).find((item) => item.moduleItemId === id && !item.media);
  if (!candidate) throw new WorkerError(404);
  const session = await openModulePdf(activeBrowser, courseId, candidate, 45_000);
  if (!session) throw new WorkerError(502);
  return session;
}

async function openCourseResources(activeBrowser: Browser, courseId: string): Promise<{
  context: BrowserContext; page: Page; resources: Resource[];
}> {
  const tabs = await client.getAllPages<Record<string, unknown>>(`/api/v1/courses/${encodeURIComponent(courseId)}/tabs`, {}, config.auditMaxPages);
  const tab = tabs.items.find((item) => item["label"] === "강의자료실" && typeof item["id"] === "string");
  const toolId = typeof tab?.["id"] === "string" ? /^context_external_tool_(\d+)$/.exec(tab["id"])?.[1] : undefined;
  if (!toolId) throw new WorkerError(404);
  const launch = await client.getJson<Record<string, unknown>>(
    `/api/v1/courses/${encodeURIComponent(courseId)}/external_tools/sessionless_launch`,
    { id: toolId, launch_type: "course_navigation" },
  );
  const context = await newReadOnlyContext(activeBrowser, canvasOrigin());
  try {
    const page = await context.newPage();
    const responsePromise = page.waitForResponse((response) => {
      try {
        const url = new URL(response.url());
        return url.origin === canvasOrigin() && url.pathname.endsWith("/resources_db") && response.status() === 200;
      } catch { return false; }
    }, { timeout: 30_000 }).catch(() => null);
    await page.goto(trustedLaunchUrl(launch["url"]).toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
    const response = await responsePromise;
    if (!response) throw new WorkerError(502);
    const raw = await response.json() as unknown;
    if (!Array.isArray(raw)) throw new WorkerError(502);
    const resources = raw.flatMap((item) => {
      const parsed = CourseResourceSchema.safeParse(item);
      if (!parsed.success) return [];
      const content = parsed.data.commons_content;
      if (parsed.data.published === false || (content?.file_name && /\.[\p{L}\p{N}]+$/u.test(content.file_name))
        && !/^(?:application\/)?pdf$/i.test(content?.content_type ?? "") && !/\.pdf$/i.test(content?.file_name ?? "")) return [];
      return [{
        resourceLocator: `course-resource:${parsed.data.resource_id}`,
        location: "course_resource" as const,
        resourceId: parsed.data.resource_id,
        moduleId: null,
        moduleItemId: null,
        moduleName: null,
        title: parsed.data.title,
        fileName: parsed.data.commons_content?.file_name ?? null,
        contentType: parsed.data.commons_content?.content_type ?? null,
        contentId: parsed.data.commons_content?.content_id ?? null,
        position: parsed.data.position ?? null,
        modulePosition: null,
        published: parsed.data.published ?? null,
        pdfAvailable: true,
      }];
    }).sort(compareResources);
    return { context, page, resources };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function loadModuleCandidates(courseId: string): Promise<ModuleCandidate[]> {
  const page = await client.getAllPages<unknown>(`/api/v1/courses/${encodeURIComponent(courseId)}/modules`, {}, config.auditMaxPages);
  const modules = page.items.flatMap((item) => {
    const parsed = ModuleSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  return (await mapConcurrent(modules, 4, async (module) => {
    const itemsPage = await client.getAllPages<unknown>(
      `/api/v1/courses/${encodeURIComponent(courseId)}/modules/${encodeURIComponent(module.id)}/items`,
      {},
      config.auditMaxPages,
    );
    return itemsPage.items.flatMap((item) => {
      const parsed = ModuleItemSchema.safeParse(item);
      if (!parsed.success || parsed.data.type !== "ExternalTool" || parsed.data["published"] === false) return [];
      return [{
        moduleId: parsed.data.module_id,
        moduleItemId: parsed.data.id,
        moduleName: module.name,
        title: parsed.data.title,
        position: parsed.data.position ?? null,
        modulePosition: module.position ?? null,
        fingerprint: createHash("sha256").update(JSON.stringify([module.id, parsed.data.title, parsed.data["content_id"] ?? null])).digest("hex"),
        media: isMediaModule(parsed.data),
      }];
    });
  })).flat();
}

async function openModulePdf(
  activeBrowser: Browser,
  courseId: string,
  candidate: ModuleCandidate,
  timeoutMs: number,
): Promise<ResourceSession | null> {
  const launch = await client.getJson<Record<string, unknown>>(
    `/api/v1/courses/${encodeURIComponent(courseId)}/external_tools/sessionless_launch`,
    { launch_type: "module_item", module_item_id: candidate.moduleItemId },
  );
  const context = await newReadOnlyContext(activeBrowser, canvasOrigin());
  try {
    const page = await context.newPage();
    const responsePromise = waitForPdf(context, timeoutMs);
    await page.goto(trustedLaunchUrl(launch["url"]).toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
    const pdfResponse = await responsePromise;
    if (!pdfResponse) {
      await context.close();
      return null;
    }
    return {
      context,
      page,
      pdfResponse,
      resource: moduleResource(candidate),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function clickAndWaitForPdf(session: ResourceSession): Promise<Response> {
  const responsePromise = waitForPdf(session.context, 45_000);
  await session.page.getByText(session.resource.title, { exact: true }).first().click({ noWaitAfter: true, timeout: 10_000 });
  const response = await responsePromise;
  if (!response) throw new WorkerError(502);
  return response;
}

function waitForPdf(context: BrowserContext, timeout: number): Promise<Response | null> {
  return context.waitForEvent("response", { timeout, predicate: (response) => {
    try {
      return response.request().method() === "GET" && response.ok() && isAllowedPdf(new URL(response.url()))
        && (response.headers()["content-type"] ?? "").toLowerCase().startsWith("application/pdf");
    } catch { return false; }
  } }).catch(() => null);
}

function moduleResource(candidate: ModuleCandidate): Resource {
  return {
    resourceLocator: `module-item:${candidate.moduleItemId}`, location: "module_item", resourceId: null,
    moduleId: candidate.moduleId, moduleItemId: candidate.moduleItemId, moduleName: candidate.moduleName,
    title: candidate.title, fileName: null, contentType: "application/pdf", contentId: null,
    position: candidate.position, modulePosition: candidate.modulePosition, published: null, pdfAvailable: true,
  };
}

function canvasOrigin(): string { return new URL(config.canvasBaseUrl).origin; }
function trustedLaunchUrl(value: unknown): URL {
  if (typeof value !== "string") throw new WorkerError(502);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== canvasOrigin()) throw new WorkerError(502);
  return url;
}
function isAllowedPdf(url: URL): boolean {
  return url.protocol === "https:" && url.hostname === "hycms.hanyang.ac.kr" && url.pathname.endsWith("/original.pdf");
}
function compareResources(left: Resource, right: Resource): number {
  if (left.location !== right.location) return left.location === "course_resource" ? -1 : 1;
  const moduleOrder = (left.modulePosition ?? Number.MAX_SAFE_INTEGER) - (right.modulePosition ?? Number.MAX_SAFE_INTEGER);
  return moduleOrder || (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER);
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
async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index] as T);
    }
  }));
  return results;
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
