import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MaterialCache, type Pages, type Resource } from "../src/learning/cache.js";
import { extractPages, renderPage } from "../src/learning/pdf.js";

const resource: Resource = {
  resourceLocator: "course-resource:8", location: "course_resource", resourceId: "8", moduleId: null,
  moduleItemId: null, moduleName: null, title: "Synthetic slides", fileName: "slides.pdf", contentType: "pdf",
  contentId: "10", position: 1, modulePosition: null, published: true, pdfAvailable: true,
};
const pdf = syntheticPdf();
const digest = createHash("sha256").update(pdf).digest("hex");
const pages: Pages = {
  version: 1, extractor: "poppler-layout-v1", figureMethod: "test",
  pages: [{ text: "first", region: null, figure: false }],
};

describe("강의자료 PDF 파이프라인", () => {
  let folder: string;
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "collegehelper-test-")); });
  afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

  it.skipIf(Boolean(spawnSync("pdfinfo", ["-v"]).error))("PDF 실제 쪽 경계, 그림 영역, 이미지 렌더링을 유지한다", async () => {
    const path = join(folder, "sample.pdf");
    await writeFile(path, pdf);
    const extracted = await extractPages(path, join(folder, "sample.txt"));
    expect(extracted.pages).toHaveLength(2);
    expect(extracted.pages[0]?.figure).toBe(true);
    expect(extracted.pages[0]?.text).toContain("Vector diagram");
    expect(extracted.pages[0]?.region?.width).toBeCloseTo(0.6, 1);
    expect(extracted.pages[1]).toMatchObject({ figure: false, region: null });
    expect(extracted.pages[1]?.text).toContain("Text only");
    const image = await renderPage(path, join(folder, "image"), 1, 96);
    expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  });

  it("이전 텍스트 캐시를 그대로 읽고, 새 PDF와 페이지를 버전 단위로 교체한다", async () => {
    const cache = new MaterialCache(folder, 1024 * 1024, 60_000);
    const course = cache.courseDir("123");
    await mkdir(course);
    await writeFile(join(course, "resource-8.json"), JSON.stringify({
      courseId: "123", resourceId: "8", title: "이전 자료", text: "합성 텍스트", cachedAt: "2026-11-16T00:00:00Z",
    }));
    await expect(cache.readLegacy("123", resource.resourceLocator)).resolves.toMatchObject({ text: "합성 텍스트", location: "course_resource" });
    const first = await cache.withResource("123", resource.resourceLocator, () => cache.save("123", resource, pdf, digest, pages));
    const next = await cache.withResource("123", resource.resourceLocator, () =>
      cache.save("123", { ...resource, contentId: "11" }, pdf, digest, { ...pages, figureMethod: "next" }));
    expect(first.pdfPath).not.toBe(next.pdfPath);
    await expect(stat(first.pdfPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(cache.read("123", resource.resourceLocator)).resolves.toMatchObject({
      meta: { sha256: digest, resource: { contentId: "11" } }, pages: { figureMethod: "next" },
    });
    expect((await stat(next.pdfPath)).mode & 0o777).toBe(0o600);
  });

  it("새 PDF가 용량 한도를 넘기면 기존 버전을 보존한다", async () => {
    const cache = new MaterialCache(folder, 2_000, 60_000);
    const first = await cache.withResource("123", resource.resourceLocator, () => cache.save("123", resource, pdf, digest, pages));
    await expect(cache.withResource("123", resource.resourceLocator, () =>
      cache.save("123", { ...resource, contentId: "11" }, Buffer.alloc(4_000), digest, pages))).rejects.toThrow("capacity");
    await expect(cache.read("123", resource.resourceLocator)).resolves.toMatchObject({ pdfPath: first.pdfPath });
  });
});

function syntheticPdf(): Buffer {
  const lines = (name: string) => [
    "BT /F1 11 Tf 40 340 Td",
    `(${name} shows the relationship between the two parts.) Tj`,
    "0 -18 Td (This additional sentence distinguishes a page with enough text.) Tj ET",
  ].join("\n");
  const stream = (content: string) => `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>",
    stream(lines("Vector diagram") + "\n2 w 50 150 85 50 re S 195 150 85 50 re S 135 175 m 195 175 l S"),
    stream(lines("Text only")),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let source = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(source);
    source += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = Buffer.byteLength(source);
  return Buffer.from(source + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
