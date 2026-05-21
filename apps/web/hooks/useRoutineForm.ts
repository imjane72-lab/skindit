import { useState } from "react"
import { correctOcrIngredients } from "@/lib/ingredient-db"
import { scanIngredients } from "@/lib/ocr-client"
import { searchOliveyoung } from "@/lib/oliveyoung-client"
import type { Product } from "@/types/analysis"

/**
 * 루틴 궁합 탭의 제품 목록 상태와 제품별 올리브영 검색·OCR 핸들러를 관리한다.
 * 각 핸들러는 productId로 해당 제품 항목만 갱신한다.
 */
export function useRoutineForm(lang: string) {
  const [products, setProducts] = useState<Product[]>([
    { id: 1, name: "", ingredients: "" },
    { id: 2, name: "", ingredients: "" },
  ])
  const [routineOyQuery, setRoutineOyQuery] = useState<Record<number, string>>(
    {}
  )
  const [routineOyLoading, setRoutineOyLoading] = useState<
    Record<number, boolean>
  >({})
  const [routineOcrLoading, setRoutineOcrLoading] = useState<
    Record<number, boolean>
  >({})

  const handleRoutineOySearch = async (productId: number) => {
    const query = routineOyQuery[productId]?.trim()
    if (!query || routineOyLoading[productId]) return
    setRoutineOyLoading((p) => ({ ...p, [productId]: true }))
    try {
      const data = await searchOliveyoung(query)
      if (!data.error && data.ingredients) {
        const ingredients = data.ingredients
        // 표시 제품명은 사용자 검색어 사용 (올리브영 원본명의 프로모션 군더더기 회피)
        const resolvedName = query
        setProducts((ps) =>
          ps.map((x) =>
            x.id === productId
              ? { ...x, ingredients, name: x.name || resolvedName }
              : x
          )
        )
      } else {
        alert(data.error || data.message || "전성분을 찾지 못했어요.")
      }
    } catch {
      alert("올리브영 검색 중 오류가 발생했어요.")
    }
    setRoutineOyLoading((p) => ({ ...p, [productId]: false }))
  }

  const handleRoutineOcr = async (productId: number, file: File) => {
    setRoutineOcrLoading((p) => ({ ...p, [productId]: true }))
    try {
      const corrected = correctOcrIngredients(await scanIngredients(file, lang))
      setProducts((ps) =>
        ps.map((x) =>
          x.id === productId ? { ...x, ingredients: corrected } : x
        )
      )
    } catch (err) {
      alert(err instanceof Error ? err.message : "OCR failed")
    }
    setRoutineOcrLoading((p) => ({ ...p, [productId]: false }))
  }

  return {
    products,
    setProducts,
    routineOyQuery,
    setRoutineOyQuery,
    routineOyLoading,
    handleRoutineOySearch,
    routineOcrLoading,
    handleRoutineOcr,
  }
}
