import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { searchPages } from "../src/materials/search.js";
import { materialFolderName, parseLocator, resolveDataDir, writeJsonAtomic } from "../src/storage/paths.js";
import { pickPdfHeaders, sanitizeListing } from "../src/storage/sanitize.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("데이터 폴더 결정", () => {
  it("명시한 폴더 → 플러그인 데이터 폴더 → OS 기본 폴더 순서로 고른다", () => {
    expect(resolveDataDir({ COLLEGEHELPER_DATA_DIR: "/x", CLAUDE_PLUGIN_DATA: "/y" }, "linux", "/home/a")).toBe("/x");
    expect(resolveDataDir({ CLAUDE_PLUGIN_DATA: "/y" }, "linux", "/home/a")).toBe("/y");
    expect(resolveDataDir({}, "darwin", "/Users/a")).toBe("/Users/a/Library/Application Support/CollegeHelper");
    expect(resolveDataDir({}, "linux", "/home/a")).toBe("/home/a/.local/share/collegehelper");
    expect(resolveDataDir({ XDG_DATA_HOME: "/data" }, "linux", "/home/a")).toBe("/data/collegehelper");
  });

  it("빈 문자열 환경 변수는 무시한다", () => {
    expect(resolveDataDir({ COLLEGEHELPER_DATA_DIR: "  " }, "linux", "/home/a")).toBe("/home/a/.local/share/collegehelper");
  });
});

describe("자료 식별자", () => {
  it("locator를 폴더 이름으로 바꾼다", () => {
    expect(materialFolderName("course-resource:678")).toBe("course-resource-678");
    expect(materialFolderName("module-item:901")).toBe("module-item-901");
  });

  it("경로 조작이 가능한 식별자는 거부한다", () => {
    expect(() => parseLocator("course-resource:../../etc")).toThrow();
    expect(() => parseLocator("other:1")).toThrow();
  });
});

describe("원자적 쓰기", () => {
  it("임시 파일을 남기지 않고 내용을 교체한다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ch-atomic-"));
    cleanup.push(dir);
    const path = join(dir, "nested", "value.json");

    await writeJsonAtomic(path, { a: 1 });
    await writeJsonAtomic(path, { a: 2 });

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ a: 2 });
    expect(await readdir(join(dir, "nested"))).toEqual(["value.json"]);
  });
});

describe("canvasRaw 정리", () => {
  it("사용자 관련 필드는 지우고 파일명·제목은 남긴다", () => {
    const result = sanitizeListing({
      resource_id: 1,
      title: "note05",
      created_user_id: 7,
      user: { name: "홍길동", email: "a@b.c" },
      display_name: "홍길동",
      commons_content: { file_name: "note05.pdf", uploader_login_id: "hong", size: 10 },
      updated_at: "2026-11-01T00:00:00Z",
    });

    expect(result).toEqual({
      resource_id: 1,
      title: "note05",
      commons_content: { file_name: "note05.pdf", size: 10 },
      updated_at: "2026-11-01T00:00:00Z",
    });
  });

  it("PDF 헤더는 갱신 판단용 네 개만 남긴다", () => {
    expect(pickPdfHeaders({
      "Last-Modified": "Mon, 01 Dec 2026 00:00:00 GMT",
      ETag: "\"abc\"",
      "content-length": "10",
      "content-type": "application/pdf",
      "set-cookie": "session=secret",
      authorization: "Bearer x",
    })).toEqual({
      "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT",
      etag: "\"abc\"",
      "content-length": "10",
      "content-type": "application/pdf",
    });
  });
});

describe("페이지 검색", () => {
  const sources = [{
    courseId: "1",
    resourceLocator: "course-resource:1",
    title: "note08",
    pages: [
      { page: 1, chars: 10, kind: "text" as const, text: "Aggregation은 whole-part 관계" },
      { page: 2, chars: 10, kind: "text" as const, text: "aggregation, aggregation, AGGREGATION" },
      { page: 3, chars: 10, kind: "text" as const, text: "관계 없음" },
    ],
  }];

  it("조사가 붙어도, 대소문자가 달라도 찾고 일치가 많은 페이지를 먼저 준다", () => {
    const hits = searchPages(sources, "aggregation");

    expect(hits.map((hit) => [hit.page, hit.matches])).toEqual([[2, 3], [1, 1]]);
    expect(hits[1]?.snippet).toContain("Aggregation은");
  });

  it("정규식 특수문자를 글자 그대로 찾는다", () => {
    expect(searchPages([{ ...sources[0]!, pages: [{ page: 1, chars: 4, kind: "text", text: "1..* 다중성" }] }], "1..*")).toHaveLength(1);
    expect(searchPages(sources, "a.g")).toHaveLength(0);
  });

  it("빈 검색어는 결과가 없다", () => {
    expect(searchPages(sources, "  ")).toEqual([]);
  });
});
