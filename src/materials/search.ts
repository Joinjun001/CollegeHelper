import type { PageKind, PageText } from "../storage/schemas.js";

export interface SearchablePages {
  courseId: string;
  resourceLocator: string;
  title: string;
  pages: PageText[];
}

export interface SearchHit {
  courseId: string;
  resourceLocator: string;
  title: string;
  page: number;
  kind: PageKind;
  matches: number;
  snippet: string;
}

const SNIPPET_RADIUS = 80;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 페이지 텍스트에서 부분 문자열을 찾는다. 대소문자를 무시하고 NFC로 맞춘 뒤 비교한다.
 * 부분 문자열 검색이라 "aggregation은"처럼 조사가 붙어도 찾는다.
 * 일치 횟수가 많은 페이지가 먼저 오고, 같으면 자료·페이지 순서를 유지한다.
 */
export function searchPages(sources: SearchablePages[], query: string, limit = 20): SearchHit[] {
  const needle = query.trim().normalize("NFC");
  if (needle.length === 0) return [];
  const pattern = new RegExp(escapeRegExp(needle), "giu");
  const hits: SearchHit[] = [];
  for (const source of sources) {
    for (const page of source.pages) {
      const text = page.text.normalize("NFC");
      const found = [...text.matchAll(pattern)];
      const first = found[0];
      if (!first) continue;
      hits.push({
        courseId: source.courseId,
        resourceLocator: source.resourceLocator,
        title: source.title,
        page: page.page,
        kind: page.kind,
        matches: found.length,
        snippet: makeSnippet(text, first.index, first[0].length),
      });
    }
  }
  // Array.prototype.sort는 안정 정렬이라 같은 일치 횟수끼리는 원래 순서가 유지된다.
  return hits.sort((a, b) => b.matches - a.matches).slice(0, Math.max(1, limit));
}

function makeSnippet(text: string, start: number, length: number): string {
  const from = Math.max(0, start - SNIPPET_RADIUS);
  const to = Math.min(text.length, start + length + SNIPPET_RADIUS);
  const body = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}
