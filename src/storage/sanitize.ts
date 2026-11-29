/**
 * canvasRaw에 저장하기 전에 개인정보로 보이는 필드를 지운다.
 * 키 이름에 user·email·login·name이 들어가면 제거하되, 자료 식별에 필요한 file_name·title은 남긴다.
 */
const BlockedKeyPattern = /user|email|login|name/i;
// display_name은 Canvas 사용자 객체에서도 쓰이므로 허용하지 않는다.
const AllowedKeys = new Set(["file_name", "filename", "title"]);
const MaxDepth = 8;

export function sanitizeListing(value: Record<string, unknown>): Record<string, unknown> {
  const result = sanitizeValue(value, 0);
  return isPlainObject(result) ? result : {};
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > MaxDepth) return null;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (!isPlainObject(value)) return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (BlockedKeyPattern.test(lower) && !AllowedKeys.has(lower)) continue;
    output[key] = sanitizeValue(item, depth + 1);
  }
  return output;
}

const KeptHeaders = ["last-modified", "etag", "content-length", "content-type"] as const;

/** PDF 응답 헤더 중 갱신 판단에 쓸 네 개만 남긴다. 쿠키·인증 헤더는 저장하지 않는다. */
export function pickPdfHeaders(headers: Record<string, string>): Record<string, string> {
  const lowered = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const output: Record<string, string> = {};
  for (const key of KeptHeaders) {
    const value = lowered.get(key);
    if (value !== undefined) output[key] = value;
  }
  return output;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
