import { resizeImage } from "@/lib/image"

/**
 * 이미지에서 화장품 전성분 텍스트를 추출한다.
 * 리사이즈 후 /api/ocr 호출 → 인식된 원문 텍스트를 반환.
 * 실패 시 throw (호출부에서 alert 등으로 처리). 성분명 교정(correctOcrIngredients)은 호출부 책임.
 */
export async function scanIngredients(file: File, lang: string): Promise<string> {
  const resized = await resizeImage(file)
  const res = await fetch("/api/ocr", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image: resized, lang }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error)
  return data.text
}
