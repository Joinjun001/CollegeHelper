import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CanvasClient } from "../src/canvas/client.js";
import { CanvasService } from "../src/canvas/service.js";
import { LearningResourceClient } from "../src/learning/client.js";
import { createCollegeHelperMcpServer } from "../src/mcp/server.js";

describe("MCP server", () => {
  let server: McpServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    await server?.close();
  });

  it("lists tools and calls a read-only Canvas tool", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify([
      { id: 999001, name: "테스트 과목", course_code: "TEST101", workflow_state: "available" },
    ]), { status: 200, headers: { "content-type": "application/json" } }));
    const canvas = new CanvasClient({
      baseUrl: "https://learning.example.edu",
      accessToken: "test-token",
      timeoutMs: 1_000,
      fetchImpl,
    });
    const service = new CanvasService(canvas, 2);
    server = createCollegeHelperMcpServer(service);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    client = new Client({ name: "college-helper-test", version: "0.1.0" });
    await client.connect(clientTransport);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      "list_courses",
      "get_today_tasks",
      "get_upcoming_tasks",
      "get_announcements",
      "get_course_modules",
      "get_course_module_items",
      "get_assignment_context",
    ]);
    expect(tools.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);

    const result = await client.callTool({ name: "list_courses", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      source: "Canvas LMS",
      untrustedContent: true,
      courses: [{ id: "999001", name: "테스트 과목" }],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("모듈 항목 locator로 학습자료 원문 도구를 호출한다", async () => {
    const canvasFetch = vi.fn<typeof fetch>();
    const learningFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      courseId: "999001",
      resourceLocator: "module-item:456",
      location: "module_item",
      resourceId: null,
      moduleItemId: "456",
      title: "주차별 PDF",
      text: "합성 테스트 본문",
      offset: 0,
      nextOffset: null,
      totalChars: 9,
      cachedAt: "2026-11-16T00:00:00.000Z",
    }), { status: 200 }));
    const canvas = new CanvasClient({
      baseUrl: "https://learning.example.edu",
      accessToken: "test-token",
      timeoutMs: 1_000,
      fetchImpl: canvasFetch,
    });
    const learning = new LearningResourceClient("http://worker:3200", 1_000, learningFetch);
    server = createCollegeHelperMcpServer(new CanvasService(canvas, 2), learning);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "college-helper-test", version: "0.1.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "get_learning_resource_text",
      arguments: { courseId: "999001", resourceLocator: "module-item:456" },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ resourceLocator: "module-item:456", moduleItemId: "456" });
    expect(learningFetch).toHaveBeenCalledTimes(1);
  });

  it("PDF 페이지 이미지를 MCP 이미지 콘텐츠로 반환한다", async () => {
    const canvasFetch = vi.fn<typeof fetch>();
    const learningFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      courseId: "999001",
      resourceLocator: "module-item:456",
      title: "주차별 PDF",
      page: 3,
      pageCount: 24,
      dpi: 144,
      mimeType: "image/png",
      imageData: "aW1hZ2U=",
      byteLength: 5,
      cached: false,
    }), { status: 200 }));
    const canvas = new CanvasClient({
      baseUrl: "https://learning.example.edu",
      accessToken: "test-token",
      timeoutMs: 1_000,
      fetchImpl: canvasFetch,
    });
    server = createCollegeHelperMcpServer(
      new CanvasService(canvas, 2),
      new LearningResourceClient("http://worker:3200", 1_000, learningFetch),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "college-helper-test", version: "0.1.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "get_learning_resource_page_image",
      arguments: { courseId: "999001", resourceLocator: "module-item:456", page: 3, dpi: 144 },
    });

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }),
    ]));
    expect(result.structuredContent).toMatchObject({ page: 3, pageCount: 24, cached: false });
    expect(JSON.stringify(result.structuredContent)).not.toContain("aW1hZ2U=");

    const tools = await client.listTools();
    const pageImageTool = tools.tools.find((tool) => tool.name === "get_learning_resource_page_image");
    expect(pageImageTool?._meta).toMatchObject({ ui: { resourceUri: "ui://college-helper/pdf-page-image-v4.html" } });
    expect(tools.tools.find((tool) => tool.name === "open_learning_resource_page_fullscreen")?._meta).toMatchObject({
      ui: { resourceUri: "ui://college-helper/pdf-page-fullscreen-v1.html" },
    });

    const resource = await client.readResource({ uri: "ui://college-helper/pdf-page-image-v2.html" });
    expect(resource.contents[0]).toMatchObject({
      uri: "ui://college-helper/pdf-page-image-v2.html",
      mimeType: "text/html;profile=mcp-app",
    });
    const widgetContent = resource.contents[0];
    expect(widgetContent && "text" in widgetContent ? widgetContent.text : "").toContain("CollegeHelper PDF page viewer");
    const fullscreen = await client.readResource({ uri: "ui://college-helper/pdf-page-fullscreen-v1.html" });
    expect(fullscreen.contents[0]).toMatchObject({ _meta: { "openai/ui": { availableDisplayModes: ["fullscreen"] } } });
  });
});
