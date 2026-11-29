import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { classifyPage, countChars, extractPages, getPageCount, renderPage } from "../src/materials/pdf.js";

const fixture = join(import.meta.dirname, "fixtures", "slides-3p.pdf");

describe("PDF 페이지 처리", () => {
  it("페이지 수를 읽는다", async () => {
    expect(await getPageCount(fixture)).toBe(3);
  });

  it("페이지별 텍스트를 나누고 종류를 판정한다", async () => {
    const pages = await extractPages(fixture);

    expect(pages.map((page) => page.page)).toEqual([1, 2, 3]);
    expect(pages.map((page) => page.kind)).toEqual(["text", "visual", "empty"]);
    expect(pages[0]?.text).toContain("whole이 part의 라이프타임을 책임진다");
    expect(pages[0]?.text).toContain("Composition aggregation");
    expect(pages[1]?.text).toContain("SalesLineItem");
    expect(pages[2]?.text).toBe("");
    expect(pages[2]?.chars).toBe(0);
  });

  it("공백을 빼고 글자 수를 센다", () => {
    expect(countChars(" a b\n\t c ")).toBe(3);
    expect(countChars("한 글")).toBe(2);
  });

  it("글자 수 기준으로 kind를 정한다", () => {
    expect(classifyPage(0)).toBe("empty");
    expect(classifyPage(79)).toBe("visual");
    expect(classifyPage(80)).toBe("text");
  });

  it("요청한 페이지만 PNG로 그린다", async () => {
    const image = await renderPage(fixture, 2, 96);

    expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    // 16:9 슬라이드를 96 DPI로 그리면 가로가 약 960px
    expect(image.readUInt32BE(16)).toBeGreaterThan(900);
    expect(image.readUInt32BE(16)).toBeLessThan(1_100);
  });

  it("범위를 벗어난 페이지는 거부한다", async () => {
    await expect(renderPage(fixture, 4, 96)).rejects.toThrow("1부터 3 사이");
  });
});
