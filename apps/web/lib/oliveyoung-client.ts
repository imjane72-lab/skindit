/**
 * 올리브영 제품 검색 클라이언트 (서버는 ScrapingBee 경유 크롤링)
 */

export interface OliveyoungResult {
  /** 검색/크롤링 단계의 에러 메시지 */
  error?: string
  /** 추출된 전성분 문자열 */
  ingredients?: string
  /** 크롤링으로 확인된 실제 제품명 */
  productName?: string
  /** 전성분을 못 찾았을 때의 안내 메시지 */
  message?: string
}

/**
 * 키워드로 올리브영 제품을 검색해 전성분을 가져온다.
 * /api/oliveyoung 응답을 그대로 반환 — 결과 분기(error/ingredients/message)는 호출부에서 처리.
 */
export async function searchOliveyoung(keyword: string): Promise<OliveyoungResult> {
  const res = await fetch("/api/oliveyoung", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keyword }),
  })
  return res.json()
}
