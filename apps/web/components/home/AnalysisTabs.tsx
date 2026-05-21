"use client"

interface AnalysisTabsProps {
  t: (ko: string, en: string) => string
  /** 현재 선택된 탭 id */
  tab: string
  setTab: (id: string) => void
}

const TABS = [
  { id: "single", ko: "단일 제품", en: "Single Product", icon: "💊" },
  { id: "routine", ko: "루틴 궁합", en: "Routine Check", icon: "🧴" },
  { id: "compare", ko: "성분 비교", en: "Compare", icon: "⚖️" },
]

/**
 * 분석 모드 탭 바 (단일 / 루틴 / 비교).
 * 선택된 탭을 흰 배경으로 강조하고, 클릭 시 setTab으로 전환한다.
 */
export default function AnalysisTabs({ t, tab, setTab }: AnalysisTabsProps) {
  return (
    <div
      id="analysis-tabs"
      className="mb-8 flex gap-1 rounded-2xl bg-gray-100/80 p-1"
    >
      {TABS.map((tb) => (
        <button
          key={tb.id}
          onClick={() => setTab(tb.id)}
          className={`flex-1 rounded-xl py-2.5 text-sm font-semibold transition-all ${
            tab === tb.id
              ? "bg-white text-gray-900 shadow-sm"
              : "text-gray-400 hover:text-gray-600"
          }`}
        >
          <span className="mr-1.5">{tb.icon}</span>
          {t(tb.ko, tb.en)}
        </button>
      ))}
    </div>
  )
}
