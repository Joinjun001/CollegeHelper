import { ALLOWED_DPI, renderPage, type Dpi } from "../materials/pdf.js";
import type { SearchHit } from "../materials/search.js";
import type { MaterialEntry } from "../storage/schemas.js";
import type { MaterialStore} from "../storage/store.js";
import { MaterialStoreError, type ListingItem } from "../storage/store.js";
import type { LearningResourcePageImage } from "./client.js";
import type { DownloadedPdf, LtiResource } from "./lti.js";

/** LMS에서 자료 목록을 찾고 PDF를 받는 쪽. 테스트에서는 가짜로 바꿔 끼운다. */
export interface ResourceFetcher {
  listResources(courseId: string): Promise<LtiResource[]>;
  downloadPdf(courseId: string, locator: string): Promise<DownloadedPdf>;
}

export interface LocalLearningOptions {
  /** 이 시간 안에 받은 목록이 있으면 LMS에 다시 묻지 않는다. */
  listingTtlMs?: number;
  /** 과목 동기화 한 번에 새로 받을 최대 자료 수 */
  maxSyncDownloads?: number;
  now?: () => Date;
}

const Source = "HY-ON 강의자료 (로컬 캐시)";

export interface MaterialSummary {
  resourceLocator: string;
  location: MaterialEntry["location"];
  title: string;
  fileName: string | null;
  moduleName: string | null;
  status: MaterialEntry["status"];
  pageCount: number | null;
  visualPageCount: number | null;
  downloadedAt: string | null;
}

export interface SyncResult {
  courseId: string;
  downloaded: string[];
  alreadyCached: number;
  failed: { resourceLocator: string; title: string }[];
  remaining: number;
}

/**
 * 로컬 모드의 강의자료 기능. 처음 한 번만 LMS에서 PDF를 받고, 이후에는 전부 로컬에서 처리한다.
 */
export class LocalLearningService {
  private readonly listingTtlMs: number;
  private readonly maxSyncDownloads: number;
  private readonly now: () => Date;
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly store: MaterialStore,
    private readonly fetcher: ResourceFetcher,
    options: LocalLearningOptions = {},
  ) {
    this.listingTtlMs = options.listingTtlMs ?? 30 * 60_000;
    this.maxSyncDownloads = options.maxSyncDownloads ?? 20;
    this.now = options.now ?? (() => new Date());
  }

  /** 과목의 강의자료 목록. 최근에 받은 목록이 있으면 LMS에 다시 묻지 않는다. */
  async listResources(courseId: string, refresh = false): Promise<Record<string, unknown>> {
    const materials = await this.ensureListing(courseId, refresh);
    return {
      source: Source,
      untrustedContent: true,
      courseId,
      listedAt: materials.listedAt,
      materials: materials.materials.map(summarize),
    };
  }

  /** 페이지 범위를 읽는다. 아직 받지 않은 자료면 먼저 받는다. */
  async readPages(courseId: string, locator: string, fromPage: number, toPage?: number): Promise<Record<string, unknown>> {
    await this.ensureCached(courseId, locator);
    const range = await this.store.readPages(courseId, locator, fromPage, toPage);
    const visualPages = range.pages.filter((page) => page.kind !== "text").map((page) => page.page);
    return {
      source: Source,
      untrustedContent: true,
      ...range,
      ...(visualPages.length > 0
        ? { note: `${visualPages.join(", ")}쪽은 텍스트가 적거나 없습니다. 그림·도표·스캔본일 수 있으니 페이지 이미지로 확인하세요.` }
        : {}),
    };
  }

  /** 로컬 PDF에서 페이지 이미지를 그린다. */
  async pageImage(courseId: string, locator: string, page: number, dpi: Dpi): Promise<LearningResourcePageImage> {
    if (!ALLOWED_DPI.includes(dpi)) throw new MaterialStoreError("지원하지 않는 해상도입니다.", "invalid_range");
    await this.ensureCached(courseId, locator);
    const range = await this.store.readPages(courseId, locator, page, page);
    const image = await renderPage(await this.store.getPdfPath(courseId, locator), page, dpi);
    return {
      courseId,
      resourceLocator: locator,
      title: range.title,
      page,
      pageCount: range.pageCount,
      dpi,
      mimeType: "image/png",
      imageData: image.toString("base64"),
      byteLength: image.length,
      cached: true,
    };
  }

  /** 받아 둔 강의자료에서 검색한다. 받지 않은 자료는 검색되지 않는다. */
  async search(query: string, courseIds: string[] = [], limit = 20): Promise<Record<string, unknown>> {
    const hits: SearchHit[] = await this.store.search(courseIds, query, limit);
    let notDownloaded = 0;
    for (const courseId of courseIds) {
      notDownloaded += (await this.store.listMaterials(courseId)).materials
        .filter((entry) => entry.status === "not_downloaded" || entry.status === "error").length;
    }
    return {
      source: Source,
      untrustedContent: true,
      query,
      hits,
      ...(notDownloaded > 0
        ? { note: `아직 받지 않은 자료 ${notDownloaded}개는 검색되지 않았습니다. sync_course_learning_resources로 먼저 받을 수 있습니다.` }
        : {}),
    };
  }

  /** 과목의 강의자료를 한꺼번에 받아 둔다. 이미 받은 자료는 건너뛴다. */
  async syncCourse(courseId: string): Promise<SyncResult> {
    const materials = await this.ensureListing(courseId, true);
    const targets = materials.materials.filter((entry) => entry.status === "not_downloaded" || entry.status === "error" || entry.status === "stale");
    const alreadyCached = materials.materials.filter((entry) => entry.status === "cached").length;
    const downloaded: string[] = [];
    const failed: SyncResult["failed"] = [];
    for (const entry of targets.slice(0, this.maxSyncDownloads)) {
      try {
        await this.download(courseId, entry.resourceLocator);
        downloaded.push(entry.resourceLocator);
      } catch {
        failed.push({ resourceLocator: entry.resourceLocator, title: entry.title });
      }
    }
    return { courseId, downloaded, alreadyCached, failed, remaining: Math.max(0, targets.length - this.maxSyncDownloads) };
  }

  private async ensureListing(courseId: string, refresh: boolean) {
    const current = await this.store.listMaterials(courseId);
    const fresh = current.listedAt !== null
      && this.now().getTime() - new Date(current.listedAt).getTime() < this.listingTtlMs;
    if (fresh && !refresh) return current;
    const resources = await this.fetcher.listResources(courseId);
    return this.store.syncListing(courseId, resources.map(toListingItem));
  }

  private async ensureCached(courseId: string, locator: string): Promise<void> {
    if (await this.store.isCached(courseId, locator)) return;
    await this.download(courseId, locator);
  }

  /** 같은 자료를 동시에 두 번 받지 않도록 진행 중인 다운로드를 공유한다. */
  private download(courseId: string, locator: string): Promise<void> {
    const key = `${courseId}:${locator}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const task = (async () => {
      let pdf: DownloadedPdf;
      try {
        pdf = await this.fetcher.downloadPdf(courseId, locator);
      } catch (error) {
        const entry = (await this.store.listMaterials(courseId)).materials.find((item) => item.resourceLocator === locator);
        if (entry) await this.store.recordError(courseId, entryToListingItem(entry), "강의자료를 받지 못했습니다.");
        throw error;
      }
      await this.store.saveDownloaded(courseId, toListingItem(pdf.resource), pdf.bytes, pdf.headers);
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }
}

export function toListingItem(resource: LtiResource): ListingItem {
  return {
    resourceLocator: resource.resourceLocator,
    location: resource.location,
    resourceId: resource.resourceId,
    moduleId: resource.moduleId,
    moduleItemId: resource.moduleItemId,
    moduleName: resource.moduleName,
    title: resource.title,
    fileName: resource.fileName,
    position: resource.position,
    modulePosition: resource.modulePosition,
    published: resource.published,
    raw: resource.raw,
  };
}

function entryToListingItem(entry: MaterialEntry): ListingItem {
  const [kind, id] = entry.resourceLocator.split(":") as [string, string];
  return {
    resourceLocator: entry.resourceLocator,
    location: entry.location,
    resourceId: kind === "course-resource" ? id : null,
    moduleId: null,
    moduleItemId: kind === "module-item" ? id : null,
    moduleName: entry.moduleName,
    title: entry.title,
    fileName: entry.fileName,
    position: entry.position,
    modulePosition: entry.modulePosition,
    published: entry.published,
    raw: {},
  };
}

function summarize(entry: MaterialEntry): MaterialSummary {
  return {
    resourceLocator: entry.resourceLocator,
    location: entry.location,
    title: entry.title,
    fileName: entry.fileName,
    moduleName: entry.moduleName,
    status: entry.status,
    pageCount: entry.pageCount,
    visualPageCount: entry.visualPageCount,
    downloadedAt: entry.downloadedAt,
  };
}
