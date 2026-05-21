import { useState } from "react"
import { correctOcrIngredients } from "@/lib/ingredient-db"
import { scanIngredients } from "@/lib/ocr-client"
import { searchOliveyoung } from "@/lib/oliveyoung-client"

/**
 * 성분 비교 탭의 두 제품(A/B) 입력 상태와 올리브영 검색·OCR 핸들러를 관리한다.
 * 제품명이 비어 있을 때만 크롤링으로 확인된 이름으로 시드한다.
 */
export function useCompareForm(lang: string) {
  const [compareA, setCompareA] = useState("")
  const [compareB, setCompareB] = useState("")
  const [compareNameA, setCompareNameA] = useState("")
  const [compareNameB, setCompareNameB] = useState("")
  const [compareOyQuery, setCompareOyQuery] = useState<Record<string, string>>(
    {}
  )
  const [compareOyLoading, setCompareOyLoading] = useState<
    Record<string, boolean>
  >({})
  const [compareOcrLoading, setCompareOcrLoading] = useState<"A" | "B" | null>(
    null
  )

  const handleCompareOySearch = async (target: "A" | "B") => {
    const query = compareOyQuery[target]?.trim()
    if (!query || compareOyLoading[target]) return
    setCompareOyLoading((p) => ({ ...p, [target]: true }))
    try {
      const data = await searchOliveyoung(query)
      if (!data.error && data.ingredients) {
        // 표시 제품명은 사용자 검색어 사용 (올리브영 원본명의 프로모션 군더더기 회피)
        const resolvedName = query
        if (target === "A") {
          setCompareA(data.ingredients)
          if (!compareNameA) setCompareNameA(resolvedName)
        } else {
          setCompareB(data.ingredients)
          if (!compareNameB) setCompareNameB(resolvedName)
        }
      } else {
        alert(data.error || data.message || "전성분을 찾지 못했어요.")
      }
    } catch {
      alert("올리브영 검색 중 오류가 발생했어요.")
    }
    setCompareOyLoading((p) => ({ ...p, [target]: false }))
  }

  const handleCompareOcr = async (target: "A" | "B", file: File) => {
    setCompareOcrLoading(target)
    try {
      const corrected = correctOcrIngredients(await scanIngredients(file, lang))
      if (target === "A") setCompareA(corrected)
      else setCompareB(corrected)
    } catch (err) {
      alert(err instanceof Error ? err.message : "OCR failed")
    }
    setCompareOcrLoading(null)
  }

  return {
    compareA,
    setCompareA,
    compareB,
    setCompareB,
    compareNameA,
    setCompareNameA,
    compareNameB,
    setCompareNameB,
    compareOyQuery,
    setCompareOyQuery,
    compareOyLoading,
    handleCompareOySearch,
    compareOcrLoading,
    handleCompareOcr,
  }
}
