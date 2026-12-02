import type { Browser, BrowserContext, Request } from "playwright";

const MediaUrl = /\.(?:mp4|m4v|webm|mov|m3u8|mpd|ts|mp3|m4a|wav|ogg)(?:[?#]|$)/i;

export async function newReadOnlyContext(browser: Browser, canvasOrigin: string): Promise<BrowserContext> {
  const context = await browser.newContext({ serviceWorkers: "block" });
  let allowedHandshake = false;
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.resourceType() !== "media" && !MediaUrl.test(request.url())) {
        if (request.method() === "GET") return route.continue();
        if (!allowedHandshake && isHandshake(request, canvasOrigin)) {
          allowedHandshake = true;
          return route.continue();
        }
      }
      return route.abort("blockedbyclient");
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    return context;
  } catch (error) {
    await context.close();
    throw error;
  }
}

function isHandshake(request: Request, origin: string): boolean {
  if (request.method() !== "POST" || !request.isNavigationRequest()) return false;
  try {
    const url = new URL(request.url());
    return url.protocol === "https:" && url.origin === origin;
  } catch { return false; }
}

export function isMediaModule(item: Record<string, unknown>): boolean {
  return [item["external_url"], item["html_url"], item["title"]].some((value) => typeof value === "string" && MediaUrl.test(value.trim()))
    || (typeof item["title"] === "string" && /^(?:동영상|녹화영상|강의영상)(?:\s|:|-|\[|$)/.test(item["title"].trim()));
}
