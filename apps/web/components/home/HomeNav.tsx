"use client"

interface HomeNavProps {
  lang: string
  /** 로고 클릭 시 결과 화면을 닫고 setup으로 복귀 (page의 reset) */
  reset: () => void
  /** 언어 전환 (전환 시 결과 페이지면 재분석까지 page에서 처리) */
  switchLang: (newLang: string) => void
}

/**
 * 상단 고정 네비게이션 바.
 *   - 좌측: skindit 로고(돋보기 + 피부 세포 마크) → 클릭 시 reset
 *   - 우측: KO/EN 언어 토글
 *
 * 상태 없는 순수 표시 컴포넌트 — 동작(reset/switchLang)은 부모(page)에서 주입.
 */
export default function HomeNav({ lang, reset, switchLang }: HomeNavProps) {
  return (
    <nav className="sticky top-0 z-50 flex h-14 items-center justify-between border-b border-gray-100/80 bg-white/80 px-6 backdrop-blur-2xl">
      <button
        onClick={reset}
        className="flex items-center gap-3 border-none bg-transparent p-0"
      >
        {/* 로고 마크 — 돋보기 + 피부 세포 */}
        <div className="bg-pastel-lime-dark relative flex h-9 w-9 items-center justify-center overflow-hidden rounded-2xl shadow-md">
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            className="relative"
          >
            <circle cx="11" cy="11" r="6" stroke="white" strokeWidth="2" />
            <path
              d="M16 16L20 20"
              stroke="white"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </div>
        <div className="flex items-baseline gap-0.5">
          <span className="font-display text-[17px] font-extrabold tracking-tight text-gray-900">
            skin
          </span>
          <span className="font-accent from-pastel-lime-dark to-pastel-gold bg-linear-to-r bg-clip-text text-[17px] font-semibold text-transparent italic">
            dit
          </span>
        </div>
      </button>
      <button
        onClick={() => switchLang(lang === "ko" ? "en" : "ko")}
        className="hover:bg-pastel-lime-dark/10 rounded-xl border border-gray-100 bg-gray-50 px-3 py-1.5 text-xs font-bold text-gray-400 transition-all hover:border-lime-200 hover:text-lime-700"
      >
        {lang === "ko" ? "EN" : "KO"}
      </button>
    </nav>
  )
}
