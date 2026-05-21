import { useState } from "react"
import { correctOcrIngredients } from "@/lib/ingredient-db"
import { scanIngredients } from "@/lib/ocr-client"
import { searchOliveyoung } from "@/lib/oliveyoung-client"

/**
 * 단일 제품 분석 탭의 입력 폼 상태(성분/제품명/올리브영 검색·OCR)를 관리한다.
 * 검색·OCR 결과를 폼 상태에 반영하는 것까지가 이 훅의 책임이다.
 */
export function useSingleForm(lang: string) {
  const [ings, setIngs] = useState("")
  const [productName, setProductName] = useState("")
  const [oyQuery, setOyQuery] = useState("")
  const [oyLoading, setOyLoading] = useState(false)
  const [oyError, setOyError] = useState("")
  const [oySuccess, setOySuccess] = useState("")
  const [ocrLoading, setOcrLoading] = useState(false)

  const handleOySearch = async () => {
    if (!oyQuery.trim() || oyLoading) return
    setOyLoading(true)
    setOyError("")
    setOySuccess("")
    try {
      const data = await searchOliveyoung(oyQuery.trim())
      if (data.error) {
        setOyError(data.error)
      } else if (data.ingredients) {
        setIngs(data.ingredients)
        // 표시 제품명은 "사용자가 입력한 검색어"를 사용한다.
        // 올리브영 원본명은 "[KBO 증정] ... 40+40ml 기획"처럼 프로모션 군더더기가 붙어
        // 지저분하므로, 헤더·히스토리에는 사용자가 친 깔끔한 이름을 노출한다.
        const resolvedName = oyQuery.trim()
        setProductName(resolvedName)
        setOySuccess(
          lang === "ko" ? "✅ 성분을 불러왔어요" : "✅ Ingredients loaded"
        )
      } else {
        setOyError(data.message || "전성분을 찾지 못했어요.")
      }
    } catch {
      setOyError("올리브영 검색 중 오류가 발생했어요.")
    }
    setOyLoading(false)
  }

  const handleOcr = async (file: File) => {
    setOcrLoading(true)
    try {
      setIngs(correctOcrIngredients(await scanIngredients(file, lang)))
    } catch (err) {
      alert(err instanceof Error ? err.message : "OCR failed")
    }
    setOcrLoading(false)
  }

  return {
    ings,
    setIngs,
    productName,
    setProductName,
    oyQuery,
    setOyQuery,
    oyLoading,
    oyError,
    oySuccess,
    handleOySearch,
    ocrLoading,
    handleOcr,
  }
}
