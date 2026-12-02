import { readFileSync } from "node:fs";
import { join } from "node:path";

export const legacyWidgetUris = ["ui://college-helper/pdf-page-image-v2.html", "ui://college-helper/pdf-page-image-v3.html"];
export const pageImageWidgetUri = "ui://college-helper/pdf-page-image-v4.html";
export const fullscreenWidgetUri = "ui://college-helper/pdf-page-fullscreen-v1.html";

const pageImageWidgetScript = readFileSync(join(process.cwd(), "public", "page-image-widget.js"), "utf8");

export const pageImageWidgetHtml = (fullscreen = false): string => `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; background: transparent; color: var(--color-text-primary, CanvasText); }
    figure { margin: 0; display: grid; gap: 10px; }
    .preview { position: relative; overflow: hidden; border-radius: 10px; background: white; }
    img { display: block; width: 100%; height: auto; }
    .cropped img { position: absolute; max-width: none; }
    .fullscreen img { width: auto; max-width: 100%; max-height: 82vh; margin-inline: auto; object-fit: contain; }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
    button { font: inherit; font-size: 13px; padding: 5px 9px; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: 6px; cursor: pointer; }
    figcaption { font-size: 13px; line-height: 1.45; color: var(--color-text-secondary, GrayText); }
    .status { min-height: 72px; display: grid; place-items: center; padding: 20px; color: var(--color-text-secondary, GrayText); }
  </style>
</head>
<body data-preferred-mode="${fullscreen ? "fullscreen" : "inline"}">
  <main id="root"><div class="status">PDF 페이지 이미지를 불러오는 중입니다.</div></main>
  <script type="module">${pageImageWidgetScript}</script>
</body>
</html>`;
