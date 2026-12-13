import localFont from "next/font/local"
import Providers from "@/components/providers"
import "./globals.css"

export const metadata = {
  title: "skindit — AI 피부 타입별 성분 분석",
  description: "2만 개+ 성분 데이터 기반, 사진 한 장으로 성분 해석부터 조합 경고까지. AI 피부 분석 서비스 skindit",
  openGraph: {
    title: "skindit — AI 피부 타입별 성분 분석",
    description: "2만 개+ 성분 데이터 기반, 사진 한 장으로 성분 해석부터 조합 경고까지. AI 피부 분석 서비스 skindit",
    siteName: "skindit",
  },
}

// 폰트 파일을 저장소에 포함(next/font/local)해 빌드 시 Google Fonts 다운로드에 의존하지 않음.
// 파일은 Google Fonts의 latin 서브셋 가변 폰트(woff2), 라이선스는 fonts/OFL-*.txt (SIL OFL 1.1).
const jakarta = localFont({
  src: [{ path: "./fonts/PlusJakartaSans-latin.woff2", weight: "400 800", style: "normal" }],
  variable: "--font-dp",
  display: "swap",
  fallback: ["sans-serif"],
})

const playfair = localFont({
  src: [
    { path: "./fonts/PlayfairDisplay-latin.woff2", weight: "400 700", style: "normal" },
    { path: "./fonts/PlayfairDisplay-Italic-latin.woff2", weight: "400 700", style: "italic" },
  ],
  variable: "--font-accent",
  display: "swap",
  fallback: ["Georgia", "serif"],
})

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="ko" className={`${jakarta.variable} ${playfair.variable}`}>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#9bce26" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="skindit" />
        <link
          rel="stylesheet"
          as="style"
          crossOrigin="anonymous"
          href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css"
        />
      </head>
      <body className="bg-gray-50 min-h-screen">
        <Providers>{children}</Providers>
      </body>
    </html>
  )
}
