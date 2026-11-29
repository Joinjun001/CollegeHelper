import { z } from "zod";

export const SCHEMA_VERSION = 1;

const Id = z.string().regex(/^\d+$/);
const Locator = z.string().regex(/^(course-resource|module-item):\d+$/);
const Timestamp = z.string().datetime({ offset: true });
const Location = z.enum(["course_resource", "module_item"]);

export const CourseInfoSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  courseId: Id,
  name: z.string().nullable(),
  courseCode: z.string().nullable(),
  term: z.string().nullable(),
  canvasBaseUrl: z.string().nullable(),
  updatedAt: Timestamp,
});
export type CourseInfo = z.infer<typeof CourseInfoSchema>;

export const MaterialStatusSchema = z.enum(["not_downloaded", "cached", "stale", "error", "missing"]);
export type MaterialStatus = z.infer<typeof MaterialStatusSchema>;

export const MaterialEntrySchema = z.object({
  resourceLocator: Locator,
  folder: z.string(),
  location: Location,
  title: z.string(),
  fileName: z.string().nullable(),
  moduleName: z.string().nullable(),
  position: z.number().int().nullable(),
  modulePosition: z.number().int().nullable(),
  published: z.boolean().nullable(),
  status: MaterialStatusSchema,
  pageCount: z.number().int().positive().nullable(),
  visualPageCount: z.number().int().nonnegative().nullable(),
  downloadedAt: Timestamp.nullable(),
});
export type MaterialEntry = z.infer<typeof MaterialEntrySchema>;

export const MaterialsFileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  courseId: Id,
  listedAt: Timestamp.nullable(),
  materials: z.array(MaterialEntrySchema),
});
export type MaterialsFile = z.infer<typeof MaterialsFileSchema>;

export const PageKindSchema = z.enum(["text", "visual", "empty"]);
export type PageKind = z.infer<typeof PageKindSchema>;

export const PageSchema = z.object({
  page: z.number().int().positive(),
  chars: z.number().int().nonnegative(),
  kind: PageKindSchema,
  text: z.string(),
});
export type PageText = z.infer<typeof PageSchema>;

export const PagesFileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  resourceLocator: Locator,
  pageCount: z.number().int().positive(),
  extractor: z.object({ tool: z.literal("pdftotext"), layout: z.boolean() }),
  pages: z.array(PageSchema),
});
export type PagesFile = z.infer<typeof PagesFileSchema>;

export const FreshnessSchema = z.object({
  method: z.enum(["listing_field", "http_headers", "ttl"]).nullable(),
  value: z.string().nullable(),
});

export const MetaFileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  resourceLocator: Locator,
  courseId: Id,
  location: Location,
  resourceId: Id.nullable(),
  moduleId: Id.nullable(),
  moduleItemId: Id.nullable(),
  title: z.string(),
  fileName: z.string().nullable(),
  pageCount: z.number().int().positive(),
  pdfBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  downloadedAt: Timestamp,
  lastCheckedAt: Timestamp,
  lastError: z.object({ at: Timestamp, reason: z.string() }).nullable(),
  freshness: FreshnessSchema,
  canvasRaw: z.object({
    listing: z.record(z.string(), z.unknown()),
    pdfHeaders: z.record(z.string(), z.string()),
  }),
});
export type MetaFile = z.infer<typeof MetaFileSchema>;
