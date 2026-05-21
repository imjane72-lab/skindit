"use client"

import { useState, useEffect } from "react"
import { useSession } from "next-auth/react"
import HomeFooter from "@/components/home/HomeFooter"
import PwaBanner from "@/components/home/PwaBanner"
import LoadingPhase from "@/components/home/LoadingPhase"
import TrendingIngredients from "@/components/home/TrendingIngredients"
import HomeHero from "@/components/home/HomeHero"
import SingleSetup from "@/components/home/SingleSetup"
import RoutineSetup from "@/components/home/RoutineSetup"
import CompareSetup from "@/components/home/CompareSetup"
import HomeNav from "@/components/home/HomeNav"
import AnalysisTabs from "@/components/home/AnalysisTabs"
import SingleResult from "@/components/analysis/SingleResult"
import RoutineResult from "@/components/analysis/RoutineResult"
import CompareResult from "@/components/analysis/CompareResult"
import ErrState from "@/components/ui/ErrState"
import { useSingleForm } from "@/hooks/useSingleForm"
import { useRoutineForm } from "@/hooks/useRoutineForm"
import { useCompareForm } from "@/hooks/useCompareForm"
import { useProfile } from "@/hooks/useProfile"
import { usePwaInstall } from "@/hooks/usePwaInstall"
import { useAnalysis } from "@/hooks/useAnalysis"

/* ════════════════════════════════════
   ROOT APP
════════════════════════════════════ */
export default function Page() {
  const { status } = useSession()
  const [lang, setLang] = useState(() => {
    if (typeof window !== "undefined")
      return localStorage.getItem("skindit_lang") || "ko"
    return "ko"
  })
  const [tab, setTab] = useState(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search)
      return params.get("tab") || "single"
    }
    return "single"
  })
  const [concerns, setConcerns] = useState<string[]>([])

  // 탭별 입력 폼(성분/제품명/검색·OCR)을 관심사별 커스텀 훅으로 분리.
  const {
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
  } = useSingleForm(lang)
  const {
    products,
    setProducts,
    routineOyQuery,
    setRoutineOyQuery,
    routineOyLoading,
    handleRoutineOySearch,
    routineOcrLoading,
    handleRoutineOcr,
  } = useRoutineForm(lang)
  const {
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
  } = useCompareForm(lang)

  // 로그인 프로필: 분석 프롬프트에 주입할 skinTypes/note 제공 + 빈 고민 시드
  const { profileNote, profileSkinTypes } = useProfile(
    status,
    concerns,
    setConcerns
  )

  // PWA 설치 배너
  const { showPwaBanner, deferredPrompt, handlePwaInstall, dismissPwa } =
    usePwaInstall(lang)

  // 분석 도메인 로직(실행·결과·로딩·히스토리·결과 복원·재분석)은 useAnalysis로 분리.
  // page는 폼 값을 호출 시점 인자로 넘기고, 결과 상태를 받아 화면에 위임한다.
  const {
    phase,
    sRes,
    rRes,
    cRes,
    streamingPreview,
    historyId,
    analyzeSingle: triggerSingle,
    analyzeRoutine: triggerRoutine,
    analyzeCompare: triggerCompare,
    reanalyze,
    retry,
    reset,
  } = useAnalysis({ status, profileSkinTypes, profileNote, setTab })

  const t = (ko: string, en: string) => (lang === "ko" ? ko : en)

  // 화면 버튼은 인자 없이 호출 → 현재 폼 값을 모아 분석 트리거에 전달
  const analyzeSingle = () =>
    triggerSingle({ lang, ings, concerns, productName })
  const analyzeRoutine = () => triggerRoutine({ lang, products })
  const analyzeCompare = () =>
    triggerCompare({ lang, compareA, compareB, compareNameA, compareNameB })

  // 로그인 후 대기 중인 분석 복원 및 실행.
  // 이 시점 status는 authenticated이므로 트리거의 인증 게이트는 통과되어 바로 실행된다.
  useEffect(() => {
    if (status !== "authenticated" || typeof window === "undefined") return
    const raw = sessionStorage.getItem("skindit_pending")
    if (!raw) return
    sessionStorage.removeItem("skindit_pending")
    try {
      const data = JSON.parse(raw)
      if (data.type === "single" && data.ings) {
        setIngs(data.ings)
        setConcerns(data.concerns || [])
        setTab("single")
        triggerSingle({
          lang: data.lang || "ko",
          ings: data.ings,
          concerns: data.concerns || [],
          productName,
        })
      } else if (data.type === "routine" && data.products) {
        setProducts(data.products)
        setTab("routine")
        triggerRoutine({ lang: data.lang || "ko", products: data.products })
      }
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  // 언어 전환: lang/localStorage 갱신은 page, 결과 페이지 재분석은 훅에 위임
  const switchLang = (newLang: string) => {
    setLang(newLang)
    try {
      localStorage.setItem("skindit_lang", newLang)
    } catch {
      /* */
    }
    reanalyze(newLang, {
      tab,
      productName,
      compareA,
      compareB,
      compareNameA,
      compareNameB,
    })
  }

  const canS = ings.trim().length > 10
  const canR = products.filter((p) => p.ingredients.trim()).length >= 2
  const canC = compareA.trim().length > 10 && compareB.trim().length > 10

  const STEP_COLORS = [
    "from-pastel-lime-dark/10 to-lime-50/40",
    "from-pastel-peach/60 to-orange-50/40",
    "from-pastel-mint/60 to-teal-50/40",
    "from-pastel-sky/60 to-blue-50/40",
    "from-pastel-lemon/60 to-yellow-50/40",
  ]
  const STEP_BORDERS = [
    "border-lime-100",
    "border-orange-100",
    "border-teal-100",
    "border-blue-100",
    "border-yellow-100",
  ]

  return (
    <div className="relative mx-auto min-h-screen max-w-160 overflow-hidden bg-white shadow-xl">
      {/* ── NAV ── */}
      <HomeNav lang={lang} reset={reset} switchLang={switchLang} />

      {/* ── HERO ── */}
      {phase === "setup" && <HomeHero t={t} lang={lang} />}

      {/* ── MAIN ── */}
      <main className="px-6 pt-10 pb-32">
        {/* ── TRENDING INGREDIENTS ── */}
        {phase === "setup" && <TrendingIngredients t={t} lang={lang} />}

        {/* Tabs */}
        {phase === "setup" && <AnalysisTabs t={t} tab={tab} setTab={setTab} />}

        {/* ── SINGLE SETUP ── */}
        {phase === "setup" && tab === "single" && (
          <SingleSetup
            t={t}
            lang={lang}
            concerns={concerns}
            setConcerns={setConcerns}
            oyQuery={oyQuery}
            setOyQuery={setOyQuery}
            oyLoading={oyLoading}
            oyError={oyError}
            oySuccess={oySuccess}
            handleOySearch={handleOySearch}
            productName={productName}
            setProductName={setProductName}
            ocrLoading={ocrLoading}
            handleOcr={handleOcr}
            ings={ings}
            setIngs={setIngs}
            canS={canS}
            analyzeSingle={analyzeSingle}
          />
        )}

        {/* ── ROUTINE SETUP ── */}
        {phase === "setup" && tab === "routine" && (
          <RoutineSetup
            t={t}
            products={products}
            setProducts={setProducts}
            routineOyQuery={routineOyQuery}
            setRoutineOyQuery={setRoutineOyQuery}
            routineOyLoading={routineOyLoading}
            handleRoutineOySearch={handleRoutineOySearch}
            routineOcrLoading={routineOcrLoading}
            handleRoutineOcr={handleRoutineOcr}
            canR={canR}
            analyzeRoutine={analyzeRoutine}
            STEP_COLORS={STEP_COLORS}
            STEP_BORDERS={STEP_BORDERS}
          />
        )}

        {/* ── COMPARE SETUP ── */}
        {phase === "setup" && tab === "compare" && (
          <CompareSetup
            t={t}
            compareA={compareA}
            setCompareA={setCompareA}
            compareNameA={compareNameA}
            setCompareNameA={setCompareNameA}
            compareB={compareB}
            setCompareB={setCompareB}
            compareNameB={compareNameB}
            setCompareNameB={setCompareNameB}
            compareOyQuery={compareOyQuery}
            setCompareOyQuery={setCompareOyQuery}
            compareOyLoading={compareOyLoading}
            handleCompareOySearch={handleCompareOySearch}
            compareOcrLoading={compareOcrLoading}
            handleCompareOcr={handleCompareOcr}
            canC={canC}
            analyzeCompare={analyzeCompare}
          />
        )}

        {/* trending moved above tabs */}

        {/* ── LOADING ── */}
        {phase === "loading" && (
          <LoadingPhase t={t} streamingPreview={streamingPreview} />
        )}

        {/* ── SINGLE RESULT ── */}
        {phase === "result" &&
          tab === "single" &&
          sRes &&
          (sRes.error ? (
            <ErrState t={t} reset={retry} message={sRes.errorMessage} />
          ) : (
            <SingleResult
              res={sRes}
              t={t}
              reset={reset}
              lang={lang}
              historyId={historyId}
            />
          ))}

        {/* ── ROUTINE RESULT ── */}
        {phase === "result" &&
          tab === "routine" &&
          rRes &&
          (rRes.error ? (
            <ErrState t={t} reset={retry} message={rRes.errorMessage} />
          ) : (
            <RoutineResult
              rRes={rRes}
              t={t}
              reset={reset}
              lang={lang}
              historyId={historyId}
            />
          ))}
        {/* ── COMPARE RESULT ── */}
        {phase === "result" &&
          tab === "compare" &&
          cRes &&
          (cRes.error ? (
            <ErrState t={t} reset={retry} message={cRes.errorMessage} />
          ) : (
            <CompareResult
              cRes={cRes}
              t={t}
              reset={reset}
              lang={lang}
              historyId={historyId}
            />
          ))}
      </main>

      {/* ── PWA Install Banner ── */}
      {showPwaBanner && phase === "setup" && (
        <PwaBanner
          t={t}
          deferredPrompt={deferredPrompt}
          onInstall={handlePwaInstall}
          onDismiss={dismissPwa}
        />
      )}

      {/* ── Footer ── */}
      {phase === "setup" && <HomeFooter t={t} />}
    </div>
  )
}
