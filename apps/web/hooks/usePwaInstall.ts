import { useEffect, useState } from "react"

/**
 * PWA 설치 배너 상태와 beforeinstallprompt 이벤트를 관리한다.
 * iOS Safari는 beforeinstallprompt를 지원하지 않아 수동 설치 안내(alert)로 폴백한다.
 */
export function usePwaInstall(lang: string) {
  const [showPwaBanner, setShowPwaBanner] = useState(false)
  const [deferredPrompt, setDeferredPrompt] = useState<Event | null>(null)

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault()
      setDeferredPrompt(e)
      setShowPwaBanner(true)
    }
    window.addEventListener("beforeinstallprompt", handler)
    // iOS Safari: beforeinstallprompt 미지원, 수동 가이드 표시
    const isIos = /iphone|ipad|ipod/.test(navigator.userAgent.toLowerCase())
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches
    if (isIos && !isStandalone) setShowPwaBanner(true)
    return () => window.removeEventListener("beforeinstallprompt", handler)
  }, [])

  const handlePwaInstall = async () => {
    if (deferredPrompt && "prompt" in deferredPrompt) {
      ;(deferredPrompt as { prompt: () => void }).prompt()
    } else {
      // iOS Safari — 설치 방법 안내
      alert(
        lang === "ko"
          ? "📱 홈 화면에 추가하는 방법\n\n1. Safari로 열기\n2. 공유 버튼 (↑) 열기\n3. '홈 화면에 추가' 클릭!\n\n완료!"
          : "📱 Add to Home Screen\n\n1. Open in Safari\n2. Tap Share button (□↑)\n3. Tap 'Add to Home Screen'!\n\nDone!"
      )
    }
    setShowPwaBanner(false)
  }

  const dismissPwa = () => {
    setShowPwaBanner(false)
  }

  return { showPwaBanner, deferredPrompt, handlePwaInstall, dismissPwa }
}
