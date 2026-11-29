import { createHash } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { extractPages } from "../materials/pdf.js";
import { searchPages, type SearchHit, type SearchablePages } from "../materials/search.js";
import { checkFreshness } from "./freshness.js";
import {
  courseDir,
  materialDir,
  materialFolderName,
  parseLocator,
  writeFileAtomic,
  writeJsonAtomic,
} from "./paths.js";
import { pickPdfHeaders, sanitizeListing } from "./sanitize.js";
import {
  CourseInfoSchema,
  MaterialsFileSchema,
  MetaFileSchema,
  PagesFileSchema,
  SCHEMA_VERSION,
  type CourseInfo,
  type MaterialEntry,
  type MaterialsFile,
  type MetaFile,
  type PageText,
  type PagesFile,
} from "./schemas.js";

/** LMS 목록에서 받은 자료 한 건. 워커가 강의자료실·모듈 응답을 이 형태로 바꿔 넘긴다. */
export interface ListingItem {
  resourceLocator: string;
  location: "course_resource" | "module_item";
  resourceId: string | null;
  moduleId: string | null;
  moduleItemId: string | null;
  moduleName: string | null;
  title: string;
  fileName: string | null;
  position: number | null;
  modulePosition: number | null;
  published: boolean | null;
  /** 원본 응답 항목. 저장 전에 개인정보 필드를 지운다. */
  raw: Record<string, unknown>;
}

export interface PageRange {
  courseId: string;
  resourceLocator: string;
  title: string;
  pageCount: number;
  pages: PageText[];
  /** 다음에 읽을 페이지. 마지막까지 읽었으면 null */
  nextPage: number | null;
}

export const MAX_PAGES_PER_READ = 10;
export const MAX_CHARS_PER_READ = 20_000;

const PdfMagic = "%PDF-";
const MaxPdfBytes = 75 * 1024 * 1024;

export class MaterialStoreError extends Error {
  constructor(message: string, readonly code: "not_found" | "not_cached" | "invalid_pdf" | "invalid_range") {
    super(message);
    this.name = "MaterialStoreError";
  }
}

export class MaterialStore {
  private readonly courseLocks = new Map<string, Promise<unknown>>();

  constructor(
    readonly dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ── 과목 정보 ──────────────────────────────────────────

  async writeCourseInfo(info: Omit<CourseInfo, "schemaVersion" | "updatedAt">): Promise<CourseInfo> {
    const value: CourseInfo = CourseInfoSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      ...info,
      updatedAt: this.timestamp(),
    });
    await writeJsonAtomic(join(courseDir(this.dataDir, info.courseId), "course.json"), value);
    return value;
  }

  async readCourseInfo(courseId: string): Promise<CourseInfo | null> {
    return readJson(join(courseDir(this.dataDir, courseId), "course.json"), CourseInfoSchema);
  }

  // ── 자료 목록 ──────────────────────────────────────────

  async listMaterials(courseId: string): Promise<MaterialsFile> {
    return await this.readMaterials(courseId) ?? emptyMaterials(courseId);
  }

  /**
   * LMS에서 받은 최신 목록을 materials.json에 반영한다.
   * - 새 자료는 not_downloaded로 추가
   * - 받아 둔 자료는 갱신 확인 결과에 따라 cached 또는 stale
   * - 목록에서 사라진 자료는 missing으로 표시하고 캐시는 지우지 않음
   */
  async syncListing(courseId: string, items: ListingItem[]): Promise<MaterialsFile> {
    return this.withCourseLock(courseId, async () => {
      const current = await this.listMaterials(courseId);
      const previous = new Map(current.materials.map((entry) => [entry.resourceLocator, entry]));
      const seen = new Set<string>();
      const next: MaterialEntry[] = [];

      for (const item of items) {
        parseLocator(item.resourceLocator);
        if (seen.has(item.resourceLocator)) continue;
        seen.add(item.resourceLocator);
        const old = previous.get(item.resourceLocator);
        let status = old?.status ?? "not_downloaded";
        if (status === "missing") status = old?.downloadedAt ? "cached" : "not_downloaded";
        if (status === "cached" || status === "stale") {
          const meta = await this.readMeta(courseId, item.resourceLocator);
          status = meta && checkFreshness(meta, item).stale ? "stale" : meta ? "cached" : "not_downloaded";
        }
        next.push({
          ...listingFields(item),
          status,
          pageCount: old?.pageCount ?? null,
          visualPageCount: old?.visualPageCount ?? null,
          downloadedAt: old?.downloadedAt ?? null,
        });
      }

      for (const old of current.materials) {
        if (!seen.has(old.resourceLocator)) next.push({ ...old, status: "missing" });
      }

      const value: MaterialsFile = {
        schemaVersion: SCHEMA_VERSION,
        courseId,
        listedAt: this.timestamp(),
        materials: next,
      };
      await this.writeMaterials(courseId, value);
      return value;
    });
  }

  // ── 자료 저장 ──────────────────────────────────────────

  /** 받은 PDF를 저장하고 페이지별 텍스트·메타데이터를 만든다. */
  async saveDownloaded(
    courseId: string,
    item: ListingItem,
    pdf: Uint8Array,
    headers: Record<string, string> = {},
  ): Promise<MaterialEntry> {
    if (pdf.byteLength === 0 || pdf.byteLength > MaxPdfBytes
      || Buffer.from(pdf.subarray(0, PdfMagic.length)).toString("ascii") !== PdfMagic) {
      throw new MaterialStoreError("PDF 파일이 아니거나 크기가 허용 범위를 벗어났습니다.", "invalid_pdf");
    }
    const dir = materialDir(this.dataDir, courseId, item.resourceLocator);
    const pdfPath = join(dir, "source.pdf");
    await writeFileAtomic(pdfPath, pdf);

    const pages = await extractPages(pdfPath);
    const pagesFile: PagesFile = {
      schemaVersion: SCHEMA_VERSION,
      resourceLocator: item.resourceLocator,
      pageCount: pages.length,
      extractor: { tool: "pdftotext", layout: false },
      pages,
    };
    await writeJsonAtomic(join(dir, "pages.json"), PagesFileSchema.parse(pagesFile));

    const at = this.timestamp();
    const meta: MetaFile = MetaFileSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      resourceLocator: item.resourceLocator,
      courseId,
      location: item.location,
      resourceId: item.resourceId,
      moduleId: item.moduleId,
      moduleItemId: item.moduleItemId,
      title: item.title,
      fileName: item.fileName,
      pageCount: pages.length,
      pdfBytes: pdf.byteLength,
      sha256: createHash("sha256").update(pdf).digest("hex"),
      downloadedAt: at,
      lastCheckedAt: at,
      lastError: null,
      freshness: { method: null, value: null },
      canvasRaw: { listing: sanitizeListing(item.raw), pdfHeaders: pickPdfHeaders(headers) },
    });
    await writeJsonAtomic(join(dir, "meta.json"), meta);

    const entry: MaterialEntry = {
      ...listingFields(item),
      status: "cached",
      pageCount: pages.length,
      visualPageCount: pages.filter((page) => page.kind !== "text").length,
      downloadedAt: at,
    };
    await this.upsertEntry(courseId, entry);
    return entry;
  }

  /** 받기에 실패한 자료를 기록한다. 이미 캐시가 있으면 캐시는 그대로 둔다. */
  async recordError(courseId: string, item: ListingItem, reason: string): Promise<void> {
    const meta = await this.readMeta(courseId, item.resourceLocator);
    const at = this.timestamp();
    if (meta) {
      await writeJsonAtomic(
        join(materialDir(this.dataDir, courseId, item.resourceLocator), "meta.json"),
        { ...meta, lastCheckedAt: at, lastError: { at, reason } },
      );
    }
    const existing = (await this.listMaterials(courseId)).materials.find((entry) => entry.resourceLocator === item.resourceLocator);
    await this.upsertEntry(courseId, {
      ...listingFields(item),
      status: meta ? existing?.status ?? "cached" : "error",
      pageCount: existing?.pageCount ?? null,
      visualPageCount: existing?.visualPageCount ?? null,
      downloadedAt: existing?.downloadedAt ?? null,
    });
  }

  // ── 조회 ───────────────────────────────────────────────

  async isCached(courseId: string, locator: string): Promise<boolean> {
    return (await this.readPagesFile(courseId, locator)) !== null && (await this.pdfExists(courseId, locator));
  }

  /** 받아 둔 원본 PDF 경로. 페이지 이미지는 여기서 그린다. */
  async getPdfPath(courseId: string, locator: string): Promise<string> {
    if (!(await this.pdfExists(courseId, locator))) {
      throw new MaterialStoreError("아직 받지 않은 자료입니다.", "not_cached");
    }
    return join(materialDir(this.dataDir, courseId, locator), "source.pdf");
  }

  /**
   * 페이지 범위를 읽는다. 한 번에 최대 MAX_PAGES_PER_READ쪽, MAX_CHARS_PER_READ자까지.
   * 글자 수 한도에 걸리면 그 앞 페이지까지만 주고 nextPage로 이어 읽게 한다(최소 1쪽은 준다).
   */
  async readPages(courseId: string, locator: string, fromPage: number, toPage?: number): Promise<PageRange> {
    const file = await this.readPagesFile(courseId, locator);
    if (!file) throw new MaterialStoreError("아직 받지 않은 자료입니다.", "not_cached");
    if (!Number.isSafeInteger(fromPage) || fromPage < 1 || fromPage > file.pageCount) {
      throw new MaterialStoreError(`페이지 번호는 1부터 ${file.pageCount} 사이여야 합니다.`, "invalid_range");
    }
    const lastRequested = Math.min(toPage ?? fromPage + MAX_PAGES_PER_READ - 1, file.pageCount, fromPage + MAX_PAGES_PER_READ - 1);
    if (lastRequested < fromPage) throw new MaterialStoreError("끝 페이지가 시작 페이지보다 앞입니다.", "invalid_range");

    const pages: PageText[] = [];
    let total = 0;
    for (const page of file.pages) {
      if (page.page < fromPage || page.page > lastRequested) continue;
      if (pages.length > 0 && total + page.text.length > MAX_CHARS_PER_READ) break;
      pages.push(page);
      total += page.text.length;
    }
    const last = pages.at(-1)?.page ?? fromPage;
    const title = (await this.readMeta(courseId, locator))?.title ?? locator;
    return {
      courseId,
      resourceLocator: locator,
      title,
      pageCount: file.pageCount,
      pages,
      nextPage: last < file.pageCount ? last + 1 : null,
    };
  }

  /** 받아 둔 자료 전체에서 검색한다. courseIds를 비우면 받아 둔 모든 과목을 찾는다. */
  async search(courseIds: string[], query: string, limit = 20): Promise<SearchHit[]> {
    const sources: SearchablePages[] = [];
    const targets = courseIds.length > 0 ? courseIds : await this.listCachedCourseIds();
    for (const courseId of targets) {
      const materials = await this.listMaterials(courseId);
      for (const entry of materials.materials) {
        if (entry.status !== "cached" && entry.status !== "stale" && entry.status !== "missing") continue;
        const file = await this.readPagesFile(courseId, entry.resourceLocator);
        if (file) sources.push({ courseId, resourceLocator: entry.resourceLocator, title: entry.title, pages: file.pages });
      }
    }
    return searchPages(sources, query, limit);
  }

  // ── 내부 ───────────────────────────────────────────────

  private async listCachedCourseIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.dataDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => /^course-(\d+)$/.exec(entry.name)?.[1] ?? []);
    } catch {
      return [];
    }
  }

  private async readMaterials(courseId: string): Promise<MaterialsFile | null> {
    return readJson(join(courseDir(this.dataDir, courseId), "materials.json"), MaterialsFileSchema);
  }

  private async writeMaterials(courseId: string, value: MaterialsFile): Promise<void> {
    await writeJsonAtomic(join(courseDir(this.dataDir, courseId), "materials.json"), MaterialsFileSchema.parse(value));
  }

  private async upsertEntry(courseId: string, entry: MaterialEntry): Promise<void> {
    await this.withCourseLock(courseId, async () => {
      const current = await this.listMaterials(courseId);
      const index = current.materials.findIndex((item) => item.resourceLocator === entry.resourceLocator);
      const materials = [...current.materials];
      if (index >= 0) materials[index] = entry;
      else materials.push(entry);
      await this.writeMaterials(courseId, { ...current, materials });
    });
  }

  private async readMeta(courseId: string, locator: string): Promise<MetaFile | null> {
    return readJson(join(materialDir(this.dataDir, courseId, locator), "meta.json"), MetaFileSchema);
  }

  private async readPagesFile(courseId: string, locator: string): Promise<PagesFile | null> {
    return readJson(join(materialDir(this.dataDir, courseId, locator), "pages.json"), PagesFileSchema);
  }

  private async pdfExists(courseId: string, locator: string): Promise<boolean> {
    try {
      await access(join(materialDir(this.dataDir, courseId, locator), "source.pdf"));
      return true;
    } catch {
      return false;
    }
  }

  /** 같은 과목의 materials.json을 동시에 고치지 않도록 과목별로 순서대로 실행한다. */
  private async withCourseLock<T>(courseId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.courseLocks.get(courseId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.courseLocks.set(courseId, run);
    try {
      return await run;
    } finally {
      if (this.courseLocks.get(courseId) === run) this.courseLocks.delete(courseId);
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function listingFields(item: ListingItem): Omit<MaterialEntry, "status" | "pageCount" | "visualPageCount" | "downloadedAt"> {
  return {
    resourceLocator: item.resourceLocator,
    folder: materialFolderName(item.resourceLocator),
    location: item.location,
    title: item.title,
    fileName: item.fileName,
    moduleName: item.moduleName,
    position: item.position,
    modulePosition: item.modulePosition,
    published: item.published,
  };
}

function emptyMaterials(courseId: string): MaterialsFile {
  return { schemaVersion: SCHEMA_VERSION, courseId, listedAt: null, materials: [] };
}

/** 파일이 없거나, 깨졌거나, 스키마 버전이 다르면 null. 호출한 쪽은 다시 만들면 된다. */
async function readJson<T>(path: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
