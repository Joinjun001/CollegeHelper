import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CanvasClient } from "../src/canvas/client.js";
import { CanvasService } from "../src/canvas/service.js";
import { LocalLearningService, type ResourceFetcher } from "../src/learning/local.js";
import { LazyBrowserManager, type LtiResource } from "../src/learning/lti.js";
import { createCollegeHelperMcpServer } from "../src/mcp/server.js";
import { MaterialStore } from "../src/storage/store.js";

const fixture = join(import.meta.dirname, "fixtures", "slides-3p.pdf");

function resource(overrides: Partial<LtiResource> = {}): LtiResource {
  return {
    resourceLocator: "course-resource:678",
    location: "course_resource",
    resourceId: "678",
    moduleId: null,
    moduleItemId: null,
    moduleName: null,
    title: "note05",
    fileName: "note05.pdf",
    contentType: "application/pdf",
    position: 5,
    modulePosition: null,
    published: true,
    pdfAvailable: true,
    raw: { resource_id: 678, title: "note05", created_user_id: 9 },
    ...overrides,
  };
}
const moduleResource = resource({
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

function fakeFetcher(pdf: Buffer, failing = new Set<string>()) {
  const resources = [resource(), moduleResource];
  const fetcher = {
    listResources: vi.fn<ResourceFetcher["listResources"]>().mockResolvedValue(resources),
    downloadPdf: vi.fn<ResourceFetcher["downloadPdf"]>().mockImplementation(async (_courseId, locator) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (failing.has(locator)) throw new Error("LTI timeout");
      const found = resources.find((item) => item.resourceLocator === locator);
      if (!found) throw new Error("not found");
      return { resource: found, bytes: pdf, headers: { "content-type": "application/pdf", "set-cookie": "secret" } };
    }),
  };
  return fetcher;
}

let dataDir: string;
let pdf: Buffer;
let now: Date;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ch-local-"));
  pdf = await readFile(fixture);
  now = new Date("2026-11-29T05:00:00.000Z");
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function service(fetcher: ResourceFetcher, options: { maxSyncDownloads?: number } = {}) {
  return new LocalLearningService(new MaterialStore(dataDir, () => now), fetcher, { now: () => now, ...options });
}

describe("LocalLearningService", () => {
  it("최근 목록이 있으면 LMS에 다시 묻지 않고, 시간이 지나거나 refresh면 다시 받는다", async () => {
    const fetcher = fakeFetcher(pdf);
    const learning = service(fetcher);

    const first = await learning.listResources("12345");
    await learning.listResources("12345");
    expect(fetcher.listResources).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ untrustedContent: true, materials: [{ status: "not_downloaded" }, { status: "not_downloaded" }] });
    expect(JSON.stringify(first)).not.toContain("created_user_id");

    now = new Date(now.getTime() + 31 * 60_000);
    await learning.listResources("12345");
    await learning.listResources("12345", true);
    expect(fetcher.listResources).toHaveBeenCalledTimes(3);
  });

  it("처음 읽을 때만 PDF를 받고 이후에는 로컬에서 읽는다", async () => {
    const fetcher = fakeFetcher(pdf);
    const learning = service(fetcher);

    const first = await learning.readPages("12345", "course-resource:678", 1, 3);
    const second = await learning.readPages("12345", "course-resource:678", 2);
    await learning.pageImage("12345", "course-resource:678", 2, 96);

    expect(fetcher.downloadPdf).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ title: "note05", pageCount: 3, nextPage: null });
    expect(first["note"]).toContain("2, 3쪽");
    expect(second).toMatchObject({ pages: [{ page: 2, kind: "visual" }, { page: 3, kind: "empty" }] });
  });

  it("같은 자료를 동시에 요청해도 한 번만 받는다", async () => {
    const fetcher = fakeFetcher(pdf);
    const learning = service(fetcher);

    await Promise.all([
      learning.readPages("12345", "course-resource:678", 1),
      learning.pageImage("12345", "course-resource:678", 1, 96),
      learning.readPages("12345", "course-resource:678", 3),
    ]);
    expect(fetcher.downloadPdf).toHaveBeenCalledTimes(1);
  });

  it("과목 동기화는 받지 않은 자료만 받고 실패한 자료를 알려준다", async () => {
    const fetcher = fakeFetcher(pdf, new Set(["module-item:901"]));
    const learning = service(fetcher);
    await learning.readPages("12345", "course-resource:678", 1);

    const result = await learning.syncCourse("12345");

    expect(result).toEqual({
      courseId: "12345",
      downloaded: [],
      alreadyCached: 1,
      failed: [{ resourceLocator: "module-item:901", title: "note06" }],
      remaining: 0,
    });
    const listed = await learning.listResources("12345");
    expect(listed["materials"]).toMatchObject([{ status: "cached" }, { status: "error" }]);
  });

  it("동기화 한 번에 받는 개수를 제한하고 남은 개수를 알려준다", async () => {
    const fetcher = fakeFetcher(pdf);
    const result = await service(fetcher, { maxSyncDownloads: 1 }).syncCourse("12345");

    expect(result.downloaded).toEqual(["course-resource:678"]);
    expect(result.remaining).toBe(1);
  });

  it("받아 둔 자료만 검색하고 받지 않은 자료 수를 알려준다", async () => {
    const learning = service(fakeFetcher(pdf));
    await learning.listResources("12345");
    await learning.readPages("12345", "course-resource:678", 1);

    const result = await learning.search("라이프타임", ["12345"]);

    expect(result["hits"]).toMatchObject([{ resourceLocator: "course-resource:678", page: 1 }]);
    expect(result["note"]).toContain("1개는 검색되지 않았습니다");
  });
});

describe("로컬 모드 MCP 도구", () => {
  let server: McpServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    await server?.close();
  });

  it("로컬 도구를 등록하고 페이지 읽기·이미지·검색을 호출한다", async () => {
    const canvas = new CanvasService(new CanvasClient({
      baseUrl: "https://learning.example.edu",
      accessToken: "test-token",
      timeoutMs: 1_000,
      fetchImpl: vi.fn<typeof fetch>(),
    }), 2);
    server = createCollegeHelperMcpServer(canvas, service(fakeFetcher(pdf)));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "college-helper-test", version: "0.1.0" });
    await client.connect(clientTransport);

    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      "list_course_learning_resources",
      "get_learning_resource_pages",
      "get_learning_resource_page_image",
      "search_learning_resources",
      "sync_course_learning_resources",
    ]));
    expect(names).not.toContain("get_learning_resource_text");

    const pages = await client.callTool({
      name: "get_learning_resource_pages",
      arguments: { courseId: "12345", resourceLocator: "course-resource:678", fromPage: 1, toPage: 1 },
    });
    expect(pages.isError).not.toBe(true);
    expect(pages.structuredContent).toMatchObject({ pages: [{ page: 1, kind: "text" }], nextPage: 2 });

    const image = await client.callTool({
      name: "get_learning_resource_page_image",
      arguments: { courseId: "12345", resourceLocator: "course-resource:678", page: 2, dpi: 96 },
    });
    expect(image.isError).not.toBe(true);
    expect(image.content).toMatchObject([{ type: "image", mimeType: "image/png" }, { type: "text" }]);
    expect(image.structuredContent).toMatchObject({ page: 2, pageCount: 3, dpi: 96 });

    const search = await client.callTool({ name: "search_learning_resources", arguments: { query: "SalesLineItem" } });
    expect(search.structuredContent).toMatchObject({ hits: [{ page: 1 }, { page: 2 }] });

    const badRange = await client.callTool({
      name: "get_learning_resource_pages",
      arguments: { courseId: "12345", resourceLocator: "course-resource:678", fromPage: 9 },
    });
    expect(badRange.isError).toBe(true);
    expect(badRange.content).toMatchObject([{ type: "text", text: "페이지 번호는 1부터 3 사이여야 합니다." }]);
  });
});

describe("LazyBrowserManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("필요할 때만 브라우저를 띄우고, 쓰지 않으면 일정 시간 뒤 닫는다", async () => {
    vi.useFakeTimers();
    const close = vi.fn().mockResolvedValue(undefined);
    const launch = vi.fn().mockResolvedValue({ close });
    const manager = new LazyBrowserManager(60_000, launch);

    expect(manager.isRunning).toBe(false);
    await manager.use(() => Promise.resolve(1));
    await manager.use(() => Promise.resolve(2));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(manager.isRunning).toBe(true);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.isRunning).toBe(false);

    await manager.use(() => Promise.resolve(3));
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("작업 중에는 닫지 않는다", async () => {
    vi.useFakeTimers();
    const close = vi.fn().mockResolvedValue(undefined);
    const manager = new LazyBrowserManager(1_000, vi.fn().mockResolvedValue({ close }));
    let finish: () => void = () => undefined;
    const running = manager.use(() => new Promise<void>((resolve) => { finish = resolve; }));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(close).not.toHaveBeenCalled();
    finish();
    await running;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("실행에 실패하면 다음 요청에서 다시 시도한다", async () => {
    const launch = vi.fn()
      .mockRejectedValueOnce(new Error("no chromium"))
      .mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
    const manager = new LazyBrowserManager(1_000, launch);

    await expect(manager.use(() => Promise.resolve(1))).rejects.toThrow("no chromium");
    await expect(manager.use(() => Promise.resolve(2))).resolves.toBe(2);
    await manager.close();
  });
});
