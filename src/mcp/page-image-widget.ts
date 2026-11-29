import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const pageImageWidgetUri = "ui://college-helper/pdf-page-image-v2.html";

/**
 * 위젯 스크립트 위치를 찾는다. Claude Desktop 같은 클라이언트가 stdio로 실행하면 작업 폴더가
 * 저장소가 아닐 수 있으므로, 현재 작업 폴더보다 이 파일 위치(src/mcp 또는 dist/src/mcp)를 먼저 본다.
 */
function findWidgetScript(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "public", "page-image-widget.js"),
    join(here, "..", "..", "..", "public", "page-image-widget.js"),
    join(process.cwd(), "public", "page-image-widget.js"),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("public/page-image-widget.js가 없습니다. npm run build:widget을 먼저 실행하세요.");
  return found;
}

const pageImageWidgetScript = readFileSync(findWidgetScript(), "utf8");

export const pageImageWidgetHtml = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; background: transparent; color: var(--color-text-primary, CanvasText); }
    figure { margin: 0; display: grid; gap: 10px; }
    img { display: block; width: 100%; height: auto; max-height: 78vh; object-fit: contain; border-radius: 10px; background: white; }
    figcaption { font-size: 13px; line-height: 1.45; color: var(--color-text-secondary, GrayText); }
    .status { min-height: 72px; display: grid; place-items: center; padding: 20px; color: var(--color-text-secondary, GrayText); }
  </style>
</head>
<body>
  <main id="root"><div class="status">PDF 페이지 이미지를 불러오는 중입니다.</div></main>
  <script type="module">${pageImageWidgetScript}</script>
</body>
</html>`;
