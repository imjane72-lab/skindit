/**
 * 클라이언트 이미지 전처리 유틸리티
 */

/**
 * 이미지 파일을 최대 변(max)을 넘지 않도록 비율 유지 리사이즈해 JPEG data URL로 반환한다.
 * OCR 업로드 페이로드 크기를 줄이기 위해 서버 전송 전 클라이언트에서 선처리한다.
 */
export function resizeImage(file: File, max = 1500): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => {
        let { width, height } = img
        if (width > max || height > max) {
          const ratio = Math.min(max / width, max / height)
          width = Math.round(width * ratio)
          height = Math.round(height * ratio)
        }
        const canvas = document.createElement("canvas")
        canvas.width = width
        canvas.height = height
        canvas.getContext("2d")!.drawImage(img, 0, 0, width, height)
        resolve(canvas.toDataURL("image/jpeg", 0.85))
      }
      img.src = reader.result as string
    }
    reader.readAsDataURL(file)
  })
}
