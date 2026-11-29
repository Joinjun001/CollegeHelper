import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { renderPage } from "../src/materials/pdf.js";
import { MaterialStore, MaterialStoreError, type ListingItem } from "../src/storage/store.js";

const fixture = join(import.meta.dirname, "fixtures", "slides-3p.pdf");
const fixedNow = () => new Date("2026-11-29T05:00:00.000Z");

function item(overrides: Partial<ListingItem> = {}): ListingItem {
  return {
    resourceLocator: "course-resource:678",
    location: "course_resource",
    resourceId: "678",
    moduleId: null,
    moduleItemId: null,
    moduleName: null,
    title: "note05",
    fileName: "note05.pdf",
    position: 5,
    modulePosition: null,
    published: true,
    raw: { resource_id: 678, title: "note05", created_user_id: 3 },
    ...overrides,
  };
}

const moduleItem = item({
  resourceLocator: "module-item:901",
  location: "module_item",
  resourceId: null,
  moduleId: "50",
  moduleItemId: "901",
  moduleName: "10주차",
  title: "note06",
  fileName: null,
  raw: { id: 901 },
});

let dataDir: string;
let store: MaterialStore;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ch-store-"));
  store = new MaterialStore(dataDir, fixedNow);
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe("MaterialStore 목록 동기화", () => {
  it("새 자료를 not_downloaded로 추가하고 출처는 필드로 구분한다", async () => {
    const result = await store.syncListing("12345", [item(), moduleItem]);

    expect(result.listedAt).toBe("2026-11-29T05:00:00.000Z");
    expect(result.materials.map((entry) => [entry.resourceLocator, entry.status, entry.location, entry.folder])).toEqual([
      ["course-resource:678", "not_downloaded", "course_resource", "course-resource-678"],
      ["module-item:901", "not_downloaded", "module_item", "module-item-901"],
    ]);
  });

  it("목록에서 사라진 자료는 missing으로 표시하고 다시 나타나면 되돌린다", async () => {
    await store.syncListing("12345", [item(), moduleItem]);
    await store.saveDownloaded("12345", item(), await readFile(fixture));

    const removed = await store.syncListing("12345", [moduleItem]);
    expect(removed.materials.find((entry) => entry.resourceLocator === "course-resource:678")?.status).toBe("missing");
    expect(await store.isCached("12345", "course-resource:678")).toBe(true);

    const restored = await store.syncListing("12345", [item(), moduleItem]);
    expect(restored.materials.find((entry) => entry.resourceLocator === "course-resource:678")?.status).toBe("cached");
  });
});

describe("MaterialStore 저장", () => {
  it("과목 폴더 아래 자료 폴더에 source.pdf·pages.json·meta.json을 만든다", async () => {
    const entry = await store.saveDownloaded("12345", item(), await readFile(fixture), {
      "Last-Modified": "Mon, 01 Dec 2026 00:00:00 GMT",
      "Set-Cookie": "secret",
    });

    expect(entry).toMatchObject({ status: "cached", pageCount: 3, visualPageCount: 2, downloadedAt: "2026-11-29T05:00:00.000Z" });
    const folder = join(dataDir, "course-12345", "course-resource-678");
    expect((await readdir(folder)).sort()).toEqual(["meta.json", "pages.json", "source.pdf"]);

    const meta = JSON.parse(await readFile(join(folder, "meta.json"), "utf8")) as Record<string, unknown>;
    expect(meta["pdfBytes"]).toBe((await readFile(fixture)).byteLength);
    expect(meta["sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(meta["canvasRaw"]).toEqual({
      listing: { resource_id: 678, title: "note05" },
      pdfHeaders: { "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT" },
    });
  });

  it("PDF가 아닌 파일은 저장하지 않는다", async () => {
    await expect(store.saveDownloaded("12345", item(), new TextEncoder().encode("<html>login</html>")))
      .rejects.toBeInstanceOf(MaterialStoreError);
    expect(await store.isCached("12345", "course-resource:678")).toBe(false);
  });

  it("받기 실패는 error로 기록하되 이미 받은 캐시는 지우지 않는다", async () => {
    await store.syncListing("12345", [item(), moduleItem]);
    await store.recordError("12345", moduleItem, "LTI 응답 시간 초과");
    await store.saveDownloaded("12345", item(), await readFile(fixture));
    await store.recordError("12345", item(), "LTI 응답 시간 초과");

    const materials = await store.listMaterials("12345");
    expect(materials.materials.find((entry) => entry.resourceLocator === "module-item:901")?.status).toBe("error");
    expect(materials.materials.find((entry) => entry.resourceLocator === "course-resource:678")?.status).toBe("cached");
    const meta = JSON.parse(await readFile(join(dataDir, "course-12345", "course-resource-678", "meta.json"), "utf8")) as Record<string, unknown>;
    expect(meta["lastError"]).toEqual({ at: "2026-11-29T05:00:00.000Z", reason: "LTI 응답 시간 초과" });
  });

  it("같은 과목 자료를 동시에 저장해도 목록이 덮어써지지 않는다", async () => {
    const pdf = await readFile(fixture);
    await Promise.all([store.saveDownloaded("12345", item(), pdf), store.saveDownloaded("12345", moduleItem, pdf)]);

    const materials = await store.listMaterials("12345");
    expect(materials.materials.map((entry) => entry.status)).toEqual(["cached", "cached"]);
  });
});

describe("MaterialStore 조회", () => {
  beforeEach(async () => {
    await store.saveDownloaded("12345", item(), await readFile(fixture));
  });

  it("페이지 번호가 붙은 범위를 돌려주고 이어 읽을 페이지를 알려준다", async () => {
    const first = await store.readPages("12345", "course-resource:678", 1, 2);
    expect(first.title).toBe("note05");
    expect(first.pages.map((page) => [page.page, page.kind])).toEqual([[1, "text"], [2, "visual"]]);
    expect(first.nextPage).toBe(3);

    const last = await store.readPages("12345", "course-resource:678", 3);
    expect(last.pages.map((page) => page.page)).toEqual([3]);
    expect(last.nextPage).toBeNull();
  });

  it("범위를 벗어나거나 받지 않은 자료는 거부한다", async () => {
    await expect(store.readPages("12345", "course-resource:678", 9)).rejects.toThrow("1부터 3 사이");
    await expect(store.readPages("12345", "course-resource:678", 3, 1)).rejects.toThrow("끝 페이지");
    await expect(store.readPages("12345", "module-item:901", 1)).rejects.toMatchObject({ code: "not_cached" });
  });

  it("로컬 PDF에서 페이지 이미지를 그린다", async () => {
    const image = await renderPage(await store.getPdfPath("12345", "course-resource:678"), 1, 96);
    expect(image.subarray(1, 4).toString("ascii")).toBe("PNG");
  });

  it("받아 둔 자료에서 검색하고 과목을 지정하지 않으면 전체에서 찾는다", async () => {
    const hits = await store.search(["12345"], "라이프타임");
    expect(hits).toMatchObject([{ resourceLocator: "course-resource:678", title: "note05", page: 1, kind: "text" }]);
    expect(await store.search([], "SalesLineItem")).toHaveLength(2);
  });

  it("깨진 JSON은 없는 것으로 보고 다시 만들 수 있게 한다", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dataDir, "course-12345", "materials.json"), "{ broken");
    expect((await store.listMaterials("12345")).materials).toEqual([]);
  });
});
