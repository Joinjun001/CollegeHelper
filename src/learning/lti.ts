import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import { z } from "zod";

import type { CanvasClient } from "../canvas/client.js";

/**
 * HY-ON 외부 학습도구(LTI) 강의자료실·모듈 자료에서 PDF를 찾고 받는 공용 모듈.
 * 홈서버 워커(scripts/learning-resource-worker.ts)와 로컬 모드가 함께 사용한다.
 */

const IdSchema = z.string().regex(/^\d+$/);
const LocatorSchema = z.string().regex(/^(course-resource|module-item):\d+$/);
const CourseResourceSchema = z.object({
  resource_id: z.union([z.string(), z.number()]).transform(String).pipe(IdSchema),
  title: z.string().min(1),
  position: z.number().int().nullable().optional(),
  published: z.boolean().nullable().optional(),
  commons_content: z.object({
    content_type: z.string().nullable().optional(),
    file_name: z.string().nullable().optional(),
  }).passthrough().optional(),
}).passthrough();
const ModuleSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(IdSchema),
  name: z.string().min(1),
  position: z.number().int().optional(),
}).passthrough();
const ModuleItemSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(IdSchema),
  module_id: z.union([z.string(), z.number()]).transform(String).pipe(IdSchema),
  title: z.string().min(1),
  type: z.string(),
  position: z.number().int().optional(),
}).passthrough();

export type ResourceLocation = "course_resource" | "module_item";

export interface LtiResource {
  resourceLocator: string;
  location: ResourceLocation;
  resourceId: string | null;
  moduleId: string | null;
  moduleItemId: string | null;
  moduleName: string | null;
  title: string;
  fileName: string | null;
  contentType: string | null;
  position: number | null;
  modulePosition: number | null;
  published: boolean | null;
  pdfAvailable: boolean;
  /** LMS가 준 원본 항목. 저장 전에 반드시 정리(sanitize)해야 한다. */
  raw: Record<string, unknown>;
}

export interface DownloadedPdf {
  resource: LtiResource;
  bytes: Buffer;
  headers: Record<string, string>;
}

export class LtiError extends Error {
  constructor(readonly status: number) {
    super(`learning resource status ${status}`);
    this.name = "LtiError";
  }
}

export interface BrowserProvider {
  use<T>(task: (browser: Browser) => Promise<T>): Promise<T>;
}

/** 늘 떠 있는 브라우저 하나를 쓰는 공급자. 홈서버 워커용. */
export class StaticBrowserProvider implements BrowserProvider {
  constructor(private readonly browser: Browser) {}
  use<T>(task: (browser: Browser) => Promise<T>): Promise<T> {
    return task(this.browser);
  }
}

/**
 * 필요할 때만 브라우저를 띄우고, 마지막 사용 후 idleMs 동안 쓰지 않으면 닫는다. 로컬 모드용.
 * 사용 중인 작업이 있으면 닫지 않는다.
 */
export class LazyBrowserManager implements BrowserProvider {
  private browser: Promise<Browser> | null = null;
  private active = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly idleMs = 5 * 60_000,
    private readonly launch: () => Promise<Browser> = () => chromium.launch({ headless: true }),
  ) {}

  async use<T>(task: (browser: Browser) => Promise<T>): Promise<T> {
    this.active += 1;
    this.clearIdleTimer();
    try {
      this.browser ??= this.launch().catch((error: unknown) => {
        this.browser = null;
        throw error;
      });
      return await task(await this.browser);
    } finally {
      this.active -= 1;
      if (this.active === 0) this.scheduleClose();
    }
  }

  get isRunning(): boolean {
    return this.browser !== null;
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const current = this.browser;
    this.browser = null;
    if (current) await (await current).close().catch(() => undefined);
  }

  private scheduleClose(): void {
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active === 0) void this.close();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

interface ModuleCandidate {
  moduleId: string;
  moduleItemId: string;
  moduleName: string;
  title: string;
  position: number | null;
  modulePosition: number | null;
  raw: Record<string, unknown>;
}

interface ResourceSession {
  context: BrowserContext;
  page: Page;
  resource: LtiResource;
  pdfResponse?: Response;
}

const MaxPdfBytes = 75 * 1024 * 1024;

export class LtiResourceFetcher {
  private readonly canvasOrigin: string;

  constructor(
    private readonly client: CanvasClient,
    canvasBaseUrl: string,
    private readonly browsers: BrowserProvider,
    private readonly maxPages = 10,
  ) {
    this.canvasOrigin = new URL(canvasBaseUrl).origin;
  }

  /** 강의자료실과 주차별 모듈에서 열람 가능한 PDF 목록을 찾는다. */
  async listResources(courseId: string): Promise<LtiResource[]> {
    IdSchema.parse(courseId);
    return this.browsers.use(async (browser) => {
      const courseResources = await this.loadCourseResources(browser, courseId).catch((error: unknown) => {
        if (error instanceof LtiError && error.status === 404) return [];
        throw error;
      });
      const candidates = await this.loadModuleCandidates(courseId);
      const moduleResources = (await mapConcurrent(candidates, 3, async (candidate) => {
        const session = await this.openModulePdf(browser, courseId, candidate, 12_000).catch(() => null);
        if (!session) return null;
        await session.context.close();
        return session.resource;
      })).filter((item): item is LtiResource => item !== null);
      return [...courseResources, ...moduleResources].sort(compareResources);
    });
  }

  /** 자료 하나의 원본 PDF를 받는다. MIME·크기·파일 서명을 확인한다. */
  async downloadPdf(courseId: string, locator: string): Promise<DownloadedPdf> {
    IdSchema.parse(courseId);
    LocatorSchema.parse(locator);
    return this.browsers.use(async (browser) => {
      const session = await this.openResource(browser, courseId, locator);
      try {
        const pdfResponse = session.pdfResponse ?? await clickAndWaitForPdf(session);
        const pdfUrl = new URL(pdfResponse.url());
        if (!isAllowedPdf(pdfUrl)) throw new LtiError(502);
        const download = await session.context.request.get(pdfUrl.toString(), { failOnStatusCode: false, timeout: 60_000 });
        const bytes = await download.body();
        const headers = download.headers();
        if (download.status() !== 200
          || !(headers["content-type"] ?? "").toLowerCase().startsWith("application/pdf")
          || bytes.length === 0 || bytes.length > MaxPdfBytes
          || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new LtiError(502);
        return { resource: session.resource, bytes, headers };
      } finally {
        await session.context.close();
      }
    });
  }

  private async openResource(browser: Browser, courseId: string, locator: string): Promise<ResourceSession> {
    const [kind, id] = LocatorSchema.parse(locator).split(":") as [string, string];
    if (kind === "course-resource") {
      const session = await this.openCourseResources(browser, courseId);
      const resource = session.resources.find((item) => item.resourceId === id);
      if (!resource) {
        await session.context.close();
        throw new LtiError(404);
      }
      return { context: session.context, page: session.page, resource };
    }
    const candidate = (await this.loadModuleCandidates(courseId)).find((item) => item.moduleItemId === id);
    if (!candidate) throw new LtiError(404);
    const session = await this.openModulePdf(browser, courseId, candidate, 45_000);
    if (!session) throw new LtiError(404);
    return session;
  }

  private async loadCourseResources(browser: Browser, courseId: string): Promise<LtiResource[]> {
    const session = await this.openCourseResources(browser, courseId);
    await session.context.close();
    return session.resources;
  }

  private async openCourseResources(browser: Browser, courseId: string): Promise<{
    context: BrowserContext; page: Page; resources: LtiResource[];
  }> {
    const tabs = await this.client.getAllPages<Record<string, unknown>>(`/api/v1/courses/${encodeURIComponent(courseId)}/tabs`, {}, this.maxPages);
    const tab = tabs.items.find((item) => item["label"] === "강의자료실" && typeof item["id"] === "string");
    const toolId = typeof tab?.["id"] === "string" ? /^context_external_tool_(\d+)$/.exec(tab["id"])?.[1] : undefined;
    if (!toolId) throw new LtiError(404);
    const launch = await this.client.getJson<Record<string, unknown>>(
      `/api/v1/courses/${encodeURIComponent(courseId)}/external_tools/sessionless_launch`,
      { id: toolId, launch_type: "course_navigation" },
    );
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await this.installReadOnlyRouting(page);
      const responsePromise = page.waitForResponse((response) => {
        try {
          const url = new URL(response.url());
          return url.origin === this.canvasOrigin && url.pathname.endsWith("/resources_db") && response.status() === 200;
        } catch { return false; }
      }, { timeout: 30_000 });
      await page.goto(this.trustedLaunchUrl(launch["url"]).toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
      const raw = await (await responsePromise).json() as unknown;
      if (!Array.isArray(raw)) throw new LtiError(502);
      const resources = raw.flatMap((item): LtiResource[] => {
        const parsed = CourseResourceSchema.safeParse(item);
        if (!parsed.success) return [];
        return [{
          resourceLocator: `course-resource:${parsed.data.resource_id}`,
          location: "course_resource",
          resourceId: parsed.data.resource_id,
          moduleId: null,
          moduleItemId: null,
          moduleName: null,
          title: parsed.data.title,
          fileName: parsed.data.commons_content?.file_name ?? null,
          contentType: parsed.data.commons_content?.content_type ?? null,
          position: parsed.data.position ?? null,
          modulePosition: null,
          published: parsed.data.published ?? null,
          pdfAvailable: true,
          raw: item as Record<string, unknown>,
        }];
      }).sort(compareResources);
      return { context, page, resources };
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  private async loadModuleCandidates(courseId: string): Promise<ModuleCandidate[]> {
    const page = await this.client.getAllPages<unknown>(`/api/v1/courses/${encodeURIComponent(courseId)}/modules`, {}, this.maxPages);
    const modules = page.items.flatMap((item) => {
      const parsed = ModuleSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
    return (await mapConcurrent(modules, 4, async (module) => {
      const itemsPage = await this.client.getAllPages<unknown>(
        `/api/v1/courses/${encodeURIComponent(courseId)}/modules/${encodeURIComponent(module.id)}/items`,
        {},
        this.maxPages,
      );
      return itemsPage.items.flatMap((item): ModuleCandidate[] => {
        const parsed = ModuleItemSchema.safeParse(item);
        if (!parsed.success || parsed.data.type !== "ExternalTool") return [];
        return [{
          moduleId: parsed.data.module_id,
          moduleItemId: parsed.data.id,
          moduleName: module.name,
          title: parsed.data.title,
          position: parsed.data.position ?? null,
          modulePosition: module.position ?? null,
          raw: item as Record<string, unknown>,
        }];
      });
    })).flat();
  }

  private async openModulePdf(
    browser: Browser,
    courseId: string,
    candidate: ModuleCandidate,
    timeoutMs: number,
  ): Promise<ResourceSession | null> {
    const launch = await this.client.getJson<Record<string, unknown>>(
      `/api/v1/courses/${encodeURIComponent(courseId)}/external_tools/sessionless_launch`,
      { launch_type: "module_item", module_item_id: candidate.moduleItemId },
    );
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage();
    try {
      await this.installReadOnlyRouting(page);
      const responsePromise = page.waitForResponse((response) => {
        try {
          return response.request().method() === "GET" && response.status() >= 200 && response.status() < 300
            && isAllowedPdf(new URL(response.url()))
            && (response.headers()["content-type"] ?? "").toLowerCase().startsWith("application/pdf");
        } catch { return false; }
      }, { timeout: timeoutMs }).catch(() => null);
      await page.goto(this.trustedLaunchUrl(launch["url"]).toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
      const pdfResponse = await responsePromise;
      if (!pdfResponse) {
        await context.close();
        return null;
      }
      return {
        context,
        page,
        pdfResponse,
        resource: {
          resourceLocator: `module-item:${candidate.moduleItemId}`,
          location: "module_item",
          resourceId: null,
          moduleId: candidate.moduleId,
          moduleItemId: candidate.moduleItemId,
          moduleName: candidate.moduleName,
          title: candidate.title,
          fileName: null,
          contentType: "application/pdf",
          position: candidate.position,
          modulePosition: candidate.modulePosition,
          published: null,
          pdfAvailable: true,
          raw: candidate.raw,
        },
      };
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  /** GET만 허용하고, 같은 Canvas 호스트의 최초 LTI 진입 POST 한 번만 예외로 둔다. */
  private async installReadOnlyRouting(page: Page): Promise<void> {
    let allowedHandshake = false;
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.continue();
      try {
        const url = new URL(request.url());
        if (!allowedHandshake && request.method() === "POST" && request.isNavigationRequest()
          && url.protocol === "https:" && url.origin === this.canvasOrigin) {
          allowedHandshake = true;
          return route.continue();
        }
      } catch { /* Invalid request URLs are blocked below. */ }
      return route.abort("blockedbyclient");
    });
  }

  private trustedLaunchUrl(value: unknown): URL {
    if (typeof value !== "string") throw new LtiError(502);
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== this.canvasOrigin) throw new LtiError(502);
    return url;
  }
}

async function clickAndWaitForPdf(session: ResourceSession): Promise<Response> {
  const responsePromise = session.page.waitForResponse((response) => {
    try {
      return response.request().method() === "GET"
        && response.status() >= 200 && response.status() < 300
        && isAllowedPdf(new URL(response.url()));
    }
    catch { return false; }
  }, { timeout: 45_000 });
  await session.page.getByText(session.resource.title, { exact: true }).first().click({ noWaitAfter: true, timeout: 10_000 });
  return responsePromise;
}

export function isAllowedPdf(url: URL): boolean {
  return url.protocol === "https:" && url.hostname === "hycms.hanyang.ac.kr" && url.pathname.endsWith("/original.pdf");
}

export function compareResources(left: LtiResource, right: LtiResource): number {
  if (left.location !== right.location) return left.location === "course_resource" ? -1 : 1;
  const moduleOrder = (left.modulePosition ?? Number.MAX_SAFE_INTEGER) - (right.modulePosition ?? Number.MAX_SAFE_INTEGER);
  return moduleOrder || (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER);
}

export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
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
