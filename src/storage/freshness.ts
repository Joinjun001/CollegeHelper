import type { MetaFile } from "./schemas.js";
import type { ListingItem } from "./store.js";

export interface FreshnessResult {
  stale: boolean;
  reason: string | null;
}

/**
 * 캐시가 LMS의 현재 자료와 같은지 판단한다.
 *
 * 판단 기준(목록 필드 / PDF 응답 헤더 / 기간 만료)은 HY-ON 실제 응답을 감사한 뒤 정한다.
 * 그 전까지는 항상 최신으로 본다. 기준이 정해지면 이 함수만 바꾼다.
 */
export function checkFreshness(meta: MetaFile, listing: ListingItem): FreshnessResult {
  // 기준이 정해지기 전에는 같은 자료인지만 확인하고 항상 최신으로 본다.
  if (meta.resourceLocator !== listing.resourceLocator) {
    throw new Error("다른 자료의 메타데이터로 갱신 여부를 판단할 수 없습니다.");
  }
  return { stale: false, reason: null };
}
