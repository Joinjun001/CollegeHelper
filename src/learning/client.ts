import { z } from "zod";

import { FigureRegion } from "./cache.js";

const ResourceSchema = z.object({
  resourceLocator: z.string().regex(/^(course-resource|module-item):\d+$/),
  location: z.enum(["course_resource", "module_item"]),
  resourceId: z.string().regex(/^\d+$/).nullable(),
  moduleId: z.string().regex(/^\d+$/).nullable(),
  moduleItemId: z.string().regex(/^\d+$/).nullable(),
  moduleName: z.string().nullable(),
  title: z.string(),
  fileName: z.string().nullable(),
  contentType: z.string().nullable(),
  position: z.number().int().nullable(),
  published: z.boolean().nullable(),
  pdfAvailable: z.boolean(),
  cached: z.boolean(),
  cacheStatus: z.enum(["cached", "stale", "text_only", "not_cached"]).optional(),
});

const ResourceListSchema = z.object({
  courseId: z.string().regex(/^\d+$/),
  resources: z.array(ResourceSchema),
  listedAt: z.iso.datetime({ offset: true }).optional(),
  complete: z.boolean().optional(),
});

const ResourceTextSchema = z.object({
  courseId: z.string().regex(/^\d+$/),
  resourceLocator: z.string().regex(/^(course-resource|module-item):\d+$/),
  location: z.enum(["course_resource", "module_item"]),
  resourceId: z.string().regex(/^\d+$/).nullable(),
  moduleItemId: z.string().regex(/^\d+$/).nullable(),
  title: z.string(),
  text: z.string(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  totalChars: z.number().int().nonnegative(),
  cachedAt: z.string().datetime({ offset: true }),
  stale: z.boolean().optional(),
});

const PageImageSchema = z.object({
  courseId: z.string().regex(/^\d+$/),
  resourceLocator: z.string().regex(/^(course-resource|module-item):\d+$/),
  title: z.string(),
  page: z.number().int().positive(),
  pageCount: z.number().int().positive(),
  dpi: z.union([z.literal(96), z.literal(144), z.literal(192)]),
  mimeType: z.literal("image/png"),
  imageData: z.string().min(1),
  byteLength: z.number().int().positive(),
  cached: z.boolean(),
  stale: z.boolean().optional(),
  figureRegion: FigureRegion.nullable().optional(),
});

export type LearningResourcePageImage = z.infer<typeof PageImageSchema>;

const ResourcePagesSchema = z.object({
  courseId: z.string().regex(/^\d+$/), resourceLocator: z.string().regex(/^(course-resource|module-item):\d+$/),
  title: z.string(), pageCount: z.number().int().positive(),
  pages: z.array(z.object({
    page: z.number().int().positive(), text: z.string(), figure: z.boolean(), hasFigurePreview: z.boolean(), truncated: z.boolean(),
  })),
  figurePages: z.array(z.number().int().positive()), nextPage: z.number().int().positive().nullable(),
  cachedAt: z.iso.datetime({ offset: true }), stale: z.boolean(), figureMethod: z.string(),
});

export class LearningResourceError extends Error {
  constructor(readonly status: number) { super("learning worker status " + status); }
}

export class LearningResourceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async list(courseId: string, refresh = false): Promise<Record<string, unknown>> {
    const suffix = refresh ? "?refresh=true" : "";
    const value = ResourceListSchema.parse(await this.get(`/courses/${encodeURIComponent(courseId)}/resources${suffix}`));
    return { source: "HY-ON 강의자료실 및 주차별 학습 모듈", untrustedContent: true, ...value,
      ...(value.complete === false ? { note: "일부 모듈 항목을 확인하지 못했거나 이전 목록을 제공했습니다. 필요하면 목록을 새로고침할 수 있습니다." } : {}) };
  }

  async getText(
    courseId: string,
    resourceId: string | undefined,
    resourceLocator: string | undefined,
    offset: number,
    maxChars: number,
  ): Promise<Record<string, unknown>> {
    const locator = resourceLocator ?? (resourceId ? `course-resource:${resourceId}` : undefined);
    if (!locator) throw new Error("learning resource locator is required");
    const params = new URLSearchParams({ locator, offset: String(offset), maxChars: String(maxChars) });
    const value = ResourceTextSchema.parse(await this.get(
      `/courses/${encodeURIComponent(courseId)}/resources/text?${params.toString()}`,
    ));
    return { source: "HY-ON 학습자료 원본 PDF", untrustedContent: true, ...value };
  }

  async getPageImage(courseId: string, resourceLocator: string, page: number, dpi: 96 | 144 | 192): Promise<LearningResourcePageImage> {
    const params = new URLSearchParams({ locator: resourceLocator, page: String(page), dpi: String(dpi) });
    return PageImageSchema.parse(await this.get(
      `/courses/${encodeURIComponent(courseId)}/resources/page-image?${params.toString()}`,
    ));
  }

  async getPages(courseId: string, locator: string, firstPage: number, lastPage: number | undefined, refresh: boolean): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ locator, firstPage: String(firstPage) });
    if (lastPage !== undefined) params.set("lastPage", String(lastPage));
    if (refresh) params.set("refresh", "true");
    const value = ResourcePagesSchema.parse(await this.get(`/courses/${encodeURIComponent(courseId)}/resources/pages?${params}`));
    const notes = [];
    if (value.stale) notes.push("최신 PDF를 받지 못해 이전에 보관한 버전을 제공합니다.");
    if (value.figurePages.length) notes.push("설명에 필요한 figurePages의 원본 그림은 get_learning_resource_page_image를 view: figure로 호출해 함께 보여 주세요. 답변 하나에 최대 3장을 사용하세요.");
    if (value.pages.some(({ truncated }) => truncated)) notes.push("한 페이지의 텍스트가 응답 한도를 넘겼습니다. 나머지 원문은 get_learning_resource_text에서 읽을 수 있습니다.");
    return { source: "HY-ON 학습자료 원본 PDF", untrustedContent: true, ...value, ...(notes.length ? { note: notes.join(" ") } : {}) };
  }

  private async get(path: string): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 120_000));
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) throw new LearningResourceError(response.status);
      return await response.json() as unknown;
    } finally {
      clearTimeout(timeout);
    }
  }
}
