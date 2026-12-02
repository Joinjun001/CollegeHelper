import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

export const Id = z.string().regex(/^\d+$/);
export const Locator = z.string().regex(/^(course-resource|module-item):\d+$/);
export const Timestamp = z.iso.datetime({ offset: true });
export const FigureRegion = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().gt(0).max(1), height: z.number().gt(0).max(1) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001);
export type FigureRegion = z.infer<typeof FigureRegion>;

export const Resource = z.object({
  resourceLocator: Locator,
  location: z.enum(["course_resource", "module_item"]),
  resourceId: Id.nullable(),
  moduleId: Id.nullable(),
  moduleItemId: Id.nullable(),
  moduleName: z.string().nullable(),
  title: z.string(),
  fileName: z.string().nullable(),
  contentType: z.string().nullable(),
  contentId: z.string().nullable(),
  position: z.number().int().nullable(),
  modulePosition: z.number().int().nullable(),
  published: z.boolean().nullable(),
  pdfAvailable: z.boolean(),
});
export type Resource = z.infer<typeof Resource>;

export const Listing = z.object({ version: z.literal(1), listedAt: Timestamp, complete: z.boolean(), resources: z.array(Resource) });
export const ModuleChecks = z.object({ version: z.literal(1), items: z.record(Id, z.object({
  kind: z.enum(["pdf", "not_pdf", "unknown"]), checkedAt: Timestamp, fingerprint: z.string(),
})) });
export const Pages = z.object({ version: z.literal(1), extractor: z.literal("poppler-layout-v1"), figureMethod: z.string(), pages: z.array(z.object({
  text: z.string(), figure: z.boolean(), region: FigureRegion.nullable(),
})).min(1) });
export type Pages = z.infer<typeof Pages>;
const Meta = z.object({
  version: z.literal(1), generation: z.uuid(), resource: Resource, cachedAt: Timestamp,
  bytes: z.number().int().positive(), sha256: z.string().regex(/^[\da-f]{64}$/),
});
export type Meta = z.infer<typeof Meta>;
const LegacyText = z.object({
  courseId: Id, resourceId: Id.nullable(), moduleItemId: Id.nullable().optional(), resourceLocator: Locator.optional(),
  location: z.enum(["course_resource", "module_item"]).optional(), title: z.string(), text: z.string(), cachedAt: Timestamp,
});

export class Lock<Key> {
  private readonly queued = new Map<Key, Promise<unknown>>();

  has(key: Key): boolean { return this.queued.has(key); }

  async run<T>(key: Key, task: () => Promise<T>): Promise<T> {
    const promise = (this.queued.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
    this.queued.set(key, promise);
    try { return await promise; } finally {
      if (this.queued.get(key) === promise) this.queued.delete(key);
    }
  }
}

export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

export interface Material {
  meta: Meta;
  pages: Pages;
  pdfPath: string;
  stale?: boolean;
}

export class MaterialCache {
  private readonly resourceLock = new Lock<string>();
  private readonly writeLock = new Lock<number>();
  private nextPruneAt = 0;

  constructor(readonly root: string, private readonly maxBytes: number, private readonly maxAgeMs: number) {}

  courseDir(courseId: string): string { return join(this.root, `course-${Id.parse(courseId)}`); }

  materialDir(courseId: string, locator: string): string {
    return join(this.courseDir(courseId), Locator.parse(locator).replace(":", "-"));
  }

  async withResource<T>(courseId: string, locator: string, work: () => Promise<T>): Promise<T> {
    return this.resourceLock.run(this.materialDir(courseId, locator), work);
  }

  async readLegacy(courseId: string, locator: string) {
    const name = locator.replace("course-resource:", "resource-").replace(":", "-");
    const entry = await readJson(join(this.courseDir(courseId), `${name}.json`), LegacyText);
    if (!entry || entry.courseId !== courseId) return null;
    if ((entry.resourceLocator ?? `course-resource:${entry.resourceId}`) !== locator) return null;
    return { ...entry, resourceLocator: locator, moduleItemId: entry.moduleItemId ?? null,
      location: entry.location ?? "course_resource" };
  }

  async readMeta(courseId: string, locator: string): Promise<Meta | null> {
    const meta = await readJson(join(this.materialDir(courseId, locator), "meta.json"), Meta);
    return meta?.resource.resourceLocator === locator ? meta : null;
  }

  async read(courseId: string, locator: string): Promise<Material | null> {
    const meta = await this.readMeta(courseId, locator);
    if (!meta) return null;
    const dir = join(this.materialDir(courseId, locator), meta.generation);
    const pdfPath = join(dir, "source.pdf");
    const [pages, pdf] = await Promise.all([readJson(join(dir, "pages.json"), Pages), stat(pdfPath).catch(() => null)]);
    if (!pages || pdf?.size !== meta.bytes) return null;
    if (Date.now() - pdf.mtimeMs >= 60 * 60_000) {
      const now = new Date();
      await utimes(pdfPath, now, now);
    }
    return { meta, pages, pdfPath };
  }

  // All three files become visible as one revision when meta.json is swapped.
  async save(courseId: string, resource: Resource, pdf: Buffer, sha256: string, pages: Pages): Promise<Material> {
    const locator = resource.resourceLocator;
    const dir = this.materialDir(courseId, locator);
    const previous = await this.readMeta(courseId, locator);
    const meta: Meta = { version: 1, generation: randomUUID(), resource, cachedAt: new Date().toISOString(), bytes: pdf.byteLength, sha256 };
    const generation = join(dir, meta.generation);
    const pdfPath = join(generation, "source.pdf");
    return this.writeLock.run(0, async () => {
      await this.prune(dir, pdf.byteLength + Buffer.byteLength(JSON.stringify(pages)));
      await mkdir(generation, { recursive: true, mode: 0o700 });
      try {
        await writeFile(pdfPath, pdf, { mode: 0o600, flag: "wx" });
        await writeJson(join(generation, "pages.json"), pages);
        await writeJson(join(dir, "meta.json"), meta);
      } catch (error) {
        await rm(generation, { recursive: true, force: true });
        throw error;
      }
      if (previous) await rm(join(dir, previous.generation), { recursive: true, force: true }).catch(() => undefined);
      return { meta, pages, pdfPath };
    });
  }

  async maintain(): Promise<void> {
    await this.writeLock.run(0, async () => {
      if (Date.now() < this.nextPruneAt) return;
      await this.prune(null, 0);
      this.nextPruneAt = Date.now() + 60 * 60_000;
    });
  }

  private async prune(replacing: string | null, incomingBytes: number): Promise<void> {
    const now = Date.now();
    const entries: { dir: string; bytes: number; touched: number }[] = [];
    for (const course of await readdir(this.root, { withFileTypes: true })) {
      if (!course.isDirectory() || !/^course-\d+$/.test(course.name)) continue;
      const courseDir = join(this.root, course.name);
      for (const entry of await readdir(courseDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^(course-resource|module-item)-\d+$/.test(entry.name)) continue;
        const dir = join(courseDir, entry.name);
        if (dir === replacing) continue;
        const meta = await readJson(join(dir, "meta.json"), Meta);
        if (!this.resourceLock.has(dir)) {
          for (const generation of await readdir(dir, { withFileTypes: true })) {
            if (generation.isDirectory() && z.uuid().safeParse(generation.name).success && generation.name !== meta?.generation) {
              await rm(join(dir, generation.name), { recursive: true, force: true });
            }
          }
        }
        if (!meta) continue;
        const [pdf, pages] = await Promise.all([
          stat(join(dir, meta.generation, "source.pdf")).catch(() => null),
          stat(join(dir, meta.generation, "pages.json")).catch(() => null),
        ]);
        if (pdf) entries.push({ dir, bytes: pdf.size + (pages?.size ?? 0), touched: pdf.mtimeMs });
      }
    }
    let bytes = incomingBytes + entries.reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of entries.sort((left, right) => left.touched - right.touched)) {
      if (bytes <= this.maxBytes && now - entry.touched < this.maxAgeMs) break;
      if (this.resourceLock.has(entry.dir)) continue;
      // Claim the resource before deleting; rendering and refresh use this same lock.
      await this.resourceLock.run(entry.dir, () => rm(entry.dir, { recursive: true, force: true }));
      bytes -= entry.bytes;
    }
    if (bytes > this.maxBytes && replacing) throw new Error("PDF cache capacity exceeded");
  }
}
