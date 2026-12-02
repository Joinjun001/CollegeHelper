import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";

const root = document.getElementById("root");
if (!root) throw new Error("PDF page image root element is missing.");

const preferFullscreen = document.body.dataset["preferredMode"] === "fullscreen";
const app = new App({ name: "CollegeHelper PDF page viewer", version: "2.0.0" },
  { availableDisplayModes: ["inline", "fullscreen"] });
let updateDisplay: (() => void) | undefined;

app.onhostcontextchanged = () => updateDisplay?.();

app.ontoolresult = (result) => {
  const image = result.content?.find((item) => item.type === "image" && item.mimeType === "image/png");
  if (!image || image.type !== "image" || !/^[A-Za-z0-9+/=]+$/.test(image.data)) {
    root.replaceChildren(statusElement("PDF 페이지 이미지를 표시하지 못했습니다."));
    return;
  }

  const metadata = isRecord(result.structuredContent) ? result.structuredContent : {};
  const title = typeof metadata["title"] === "string" ? metadata["title"] : "강의자료";
  const page = positiveInteger(metadata["page"]) ?? "?";
  const pageCount = positiveInteger(metadata["pageCount"]) ?? "?";
  const figure = document.createElement("figure");
  const preview = document.createElement("div");
  preview.className = "preview";
  const element = document.createElement("img");
  element.alt = `${title} PDF ${page}페이지 원본`;
  const caption = document.createElement("figcaption");
  const controls = document.createElement("div");
  controls.className = "controls";
  const toggleCrop = document.createElement("button");
  toggleCrop.type = "button";
  const expand = document.createElement("button");
  expand.type = "button";
  expand.textContent = "크게 보기";
  expand.addEventListener("click", () => { void changeMode("fullscreen"); });
  const region = getRegion(metadata["figureRegion"]);
  let crop = metadata["view"] === "figure" && region !== null;

  updateDisplay = () => {
    const context = app.getHostContext();
    const fullscreen = context?.displayMode === "fullscreen";
    const showCrop = crop && region && element.naturalWidth > 0;
    preview.classList.toggle("fullscreen", fullscreen && !showCrop);
    preview.classList.toggle("cropped", Boolean(showCrop));
    preview.style.aspectRatio = showCrop ? `${element.naturalWidth * region.width} / ${element.naturalHeight * region.height}` : "";
    element.style.width = showCrop ? `${100 / region.width}%` : "";
    element.style.left = showCrop ? `${-100 * region.x / region.width}%` : "";
    element.style.top = showCrop ? `${-100 * region.y / region.height}%` : "";
    toggleCrop.hidden = !region || preferFullscreen;
    toggleCrop.textContent = crop ? "원본 전체 쪽" : "그림 확대";
    expand.hidden = fullscreen || context?.availableDisplayModes?.includes("fullscreen") !== true;
    caption.textContent = `${title} · ${page}/${pageCount}페이지${showCrop ? " · 원본 그림 일부" : ""}${metadata["stale"] === true ? " · 이전 캐시" : ""}`;
  };
  toggleCrop.addEventListener("click", () => { crop = !crop; updateDisplay?.(); });
  element.addEventListener("load", updateDisplay, { once: true });
  element.addEventListener("error", () => root.replaceChildren(statusElement("PDF 페이지 이미지를 표시하지 못했습니다.")), { once: true });
  element.src = `data:image/png;base64,${image.data}`;
  preview.append(element);
  controls.append(caption, toggleCrop, expand);
  figure.append(preview, controls);
  root.replaceChildren(figure);
  updateDisplay();
};

app.ontoolcancelled = () => {
  root.replaceChildren(statusElement("PDF 페이지 이미지 요청이 취소되었습니다."));
};

await app.connect();
updateDisplay?.();
if (preferFullscreen && app.getHostContext()?.displayMode !== "fullscreen") {
  void changeMode("fullscreen");
}

async function changeMode(mode: "fullscreen"): Promise<void> {
  if (app.getHostContext()?.availableDisplayModes?.includes(mode) !== true) return;
  await app.requestDisplayMode({ mode }).catch(() => undefined);
  updateDisplay?.();
}

function statusElement(message: string): HTMLDivElement {
  const element = document.createElement("div");
  element.className = "status";
  element.textContent = message;
  return element;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function getRegion(value: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
    || ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0
    || x + width > 1.000001 || y + height > 1.000001) return null;
  return { x, y, width, height };
}
