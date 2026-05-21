"use client"

import { useState, useEffect } from "react"
import { useSession, signIn } from "next-auth/react"
import { getIngredientContext } from "@/lib/ingredient-db"
import { callAI } from "@/lib/api"
import { CONCERNS } from "@/constants/skin-data"
import type {
  SingleRes,
  RoutineRes,
  CompareRes,
  Product,
} from "@/types/analysis"
import SingleResult from "@/components/analysis/SingleResult"
import RoutineResult from "@/components/analysis/RoutineResult"
import CompareResult from "@/components/analysis/CompareResult"
import ErrState from "@/components/ui/ErrState"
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
import { sanitizeAnalysisResult } from "@/lib/safe-data"
import {
  singleSystemPrompt,
  routineSystemPrompt,
  compareSystemPrompt,
} from "@/lib/analysis-prompts"
import { useSingleForm } from "@/hooks/useSingleForm"
import { useRoutineForm } from "@/hooks/useRoutineForm"
import { useCompareForm } from "@/hooks/useCompareForm"
import { useProfile } from "@/hooks/useProfile"
import { usePwaInstall } from "@/hooks/usePwaInstall"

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
  const [phase, setPhase] = useState("setup")

  /* 결과 상태 복원 (클라이언트에서만)
   * 사용자가 분석 결과 페이지에서 새로고침/뒤로가기 후 돌아왔을 때
   * sessionStorage에 저장해둔 결과를 그대로 복원해 흐름이 끊기지 않도록 함. */
  useEffect(() => {
    history.scrollRestoration = "manual"
    try {
      const raw = sessionStorage.getItem("skindit_result")
      if (raw) {
        const saved = JSON.parse(raw)
        if (saved.phase === "result") {
          setTab(saved.tab)
          setPhase("result")
          if (saved.sRes) setSRes(saved.sRes)
          if (saved.rRes) setRRes(saved.rRes)
          if (saved.cRes) setCRes(saved.cRes)
          return
        }
      }
    } catch {
      /* sessionStorage 접근 실패는 무시하고 일반 진입으로 처리 */
    }
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior })
  }, [])
  const [concerns, setConcerns] = useState<string[]>([])
  const [sRes, setSRes] = useState<SingleRes | null>(null)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const [rRes, setRRes] = useState<RoutineRes | null>(null)
  const [cRes, setCRes] = useState<CompareRes | null>(null)
  // 스트리밍 진행 중 텍스트 (loading 화면에 표시)
  const [streamingPreview, setStreamingPreview] = useState("")
  // 언어 전환 시 재분석을 위한 마지막 입력값 보관
  const [lastIngs, setLastIngs] = useState("")
  const [lastConcerns, setLastConcerns] = useState<string[]>([])
  const [lastProducts, setLastProducts] = useState<Product[]>([])

  // 탭별 입력 폼(성분/제품명/검색·OCR)을 관심사별 커스텀 훅으로 분리.
  // 같은 이름으로 구조분해해 아래 분석 로직·JSX는 그대로 사용한다.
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

  const t = (ko: string, en: string) => (lang === "ko" ? ko : en)
  const tl = (l: string, ko: string, en: string) => (l === "ko" ? ko : en)

  const saveResultState = (t: string, s: unknown, r: unknown, c: unknown) => {
    try {
      sessionStorage.setItem(
        "skindit_result",
        JSON.stringify({ tab: t, phase: "result", sRes: s, rRes: r, cRes: c })
      )
    } catch {
      /* */
    }
  }

  // 에러 시 입력 데이터 유지한 채 setup으로 돌아가기
  const retry = () => {
    setPhase("setup")
    setSRes(null)
    setRRes(null)
    setCRes(null)
  }

  // "새 분석" 클릭 시 결과 화면 → 설정 화면으로 돌아감. 기존 입력(이름/성분)은 유지.
  // 같은 제품을 재분석하거나 일부만 수정해 재분석하는 경우가 많아 입력 보존이 UX에 유리.
  const reset = () => {
    setPhase("setup")
    setSRes(null)
    setRRes(null)
    setCRes(null)
    try {
      sessionStorage.removeItem("skindit_result")
    } catch {
      /* */
    }
  }

  // 비교 분석 실행
  const runCompareAnalysis = async (
    useLang: string,
    textA: string,
    textB: string
  ) => {
    setPhase("loading")
    setStreamingPreview("")
    const sys = compareSystemPrompt(useLang)
    const skinContext =
      profileSkinTypes.length > 0
        ? `\n⚠️ 이 사용자의 피부 타입: ${profileSkinTypes.join(", ")} — 이 피부 타입에 더 맞는 제품을 추천해주세요!`
        : ""
    const noteContext = profileNote
      ? `\n⚠️ 사용자 메모 (꼭 반영): ${profileNote}`
      : ""
    const nameA = compareNameA || "제품 1"
    const nameB = compareNameB || "제품 2"
    try {
      const raw = await callAI(
        sys,
        `${nameA} 성분:\n${textA}\n\n${nameB} 성분:\n${textB}${skinContext}${noteContext}${getIngredientContext([...textA.split(","), ...textB.split(",")].map((s) => s.trim()).filter(Boolean))}\n\n※ A/B 대신 "${nameA}", "${nameB}" 이름으로 대답해주세요.`,
        (partial) => setStreamingPreview(partial)
      )
      sanitizeAnalysisResult(raw)
      const enriched = { ...raw, compareNameA: nameA, compareNameB: nameB }
      setCRes(enriched)
      saveResultState("compare", null, null, enriched)
      // 분석 기록 저장
      setHistoryId(null)
      if (status === "authenticated") {
        fetch("/api/history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "SINGLE",
            ingredients: `[비교] [${nameA}]: ${textA.substring(0, 80)}... / [${nameB}]: ${textB.substring(0, 80)}...`,
            concerns: [],
            score: 0,
            resultJson: {
              ...raw,
              type: "compare",
              compareNameA: nameA,
              compareNameB: nameB,
            },
            lang: useLang,
          }),
        })
          .then((r) => r.json())
          .then((d) => {
            if (d.id) setHistoryId(d.id)
          })
          .catch(() => {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      const errRes = {
        error: true,
        errorMessage: msg,
        score_a: 0,
        score_b: 0,
        summary: "",
        shared: [],
        only_a: [],
        only_b: [],
        recommendation: "",
        verdict: "",
      }
      setCRes(errRes)
    }
    setPhase("result")
  }

  const runSingleAnalysis = async (
    useLang: string,
    ingredientText: string,
    concernIds: string[]
  ) => {
    setPhase("loading")
    setStreamingPreview("")
    const cl = concernIds
      .map((id) => CONCERNS.find((c) => c.id === id))
      .map((c) => (c ? tl(useLang, c.ko, c.en) : ""))
      .join(", ")
    const sys = singleSystemPrompt(useLang)
    const skinContext =
      profileSkinTypes.length > 0
        ? `\n⚠️ 이 사용자의 피부 타입: ${profileSkinTypes.join(", ")} — 이 피부 타입 기준으로 분석해주세요! 예: 민감성이면 자극 성분 더 엄격하게, 지성이면 유분 많은 성분 주의`
        : ""
    const noteContext = profileNote
      ? `\n⚠️ 사용자 메모 (꼭 반영): ${profileNote}`
      : ""
    try {
      const raw = await callAI(
        sys,
        `Concerns:${cl || "none"}${skinContext}${noteContext}\nIngredients:\n${ingredientText}${getIngredientContext(
          ingredientText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        )}`,
        (partial) => setStreamingPreview(partial)
      )
      sanitizeAnalysisResult(raw)
      // 헤더 표시용 제품 이름을 결과 객체에 포함시켜 새로고침 후에도 유지
      const enriched = { ...raw, productName: productName || undefined }
      setSRes(enriched)
      saveResultState("single", enriched, null, null)
      // 로그인 시 히스토리 저장
      setHistoryId(null)
      if (status === "authenticated") {
        fetch("/api/history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "SINGLE",
            ingredients: productName
              ? `[${productName}] ${ingredientText}`
              : ingredientText,
            concerns: concernIds,
            score: raw.overall_score || 0,
            resultJson: { ...raw, productName: productName || undefined },
            lang: useLang,
          }),
        })
          .then((r) => r.json())
          .then((d) => {
            if (d.id) setHistoryId(d.id)
          })
          .catch(() => {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      setSRes({
        error: true,
        errorMessage: msg,
        overall_score: 0,
        overall_comment: "",
      })
    }
    setPhase("result")
  }

  const runRoutineAnalysis = async (useLang: string, prods: Product[]) => {
    setPhase("loading")
    setStreamingPreview("")
    const filled = prods.filter((p) => p.ingredients.trim())
    const list = filled
      .map((p, i) => `[${p.name || `Product${i + 1}`}]: ${p.ingredients}`)
      .join("\n\n")
    const sys = routineSystemPrompt(useLang)
    const skinContext =
      profileSkinTypes.length > 0
        ? `\n⚠️ 이 사용자의 피부 타입: ${profileSkinTypes.join(", ")} — 이 피부 타입 기준으로 분석!`
        : ""
    const noteContext = profileNote
      ? `\n⚠️ 사용자 메모 (꼭 반영): ${profileNote}`
      : ""
    try {
      const raw = await callAI(
        sys,
        `${filled.length} product routine:${skinContext}${noteContext}\n\n${list}${getIngredientContext(
          filled.flatMap((p) =>
            p.ingredients
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )}`,
        (partial) => setStreamingPreview(partial)
      )
      sanitizeAnalysisResult(raw)
      if (raw.routine_score && (raw.routine_score as number) <= 10)
        raw.routine_score = (raw.routine_score as number) * 10
      const routineNames = filled.map((p) => p.name).filter(Boolean)
      const enriched = { ...raw, productNames: routineNames }
      setRRes(enriched)
      saveResultState("routine", null, enriched, null)
      // 로그인 시 히스토리 저장
      setHistoryId(null)
      if (status === "authenticated") {
        fetch("/api/history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "ROUTINE",
            ingredients: list,
            concerns: [],
            score: raw.routine_score || 0,
            resultJson: raw,
            lang: useLang,
          }),
        })
          .then((r) => r.json())
          .then((d) => {
            if (d.id) setHistoryId(d.id)
          })
          .catch(() => {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      setRRes({
        error: true,
        errorMessage: msg,
        routine_score: 0,
        routine_comment: "",
      })
    }
    setPhase("result")
  }

  // 로그인 리다이렉트 전 분석 대기 데이터를 sessionStorage에 저장
  const savePending = (type: string) => {
    if (typeof window === "undefined") return
    const data =
      type === "single"
        ? { type: "single", ings, concerns, lang }
        : { type: "routine", products, lang }
    sessionStorage.setItem("skindit_pending", JSON.stringify(data))
  }

  // 로그인 후 대기 중인 분석 복원 및 실행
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
        setLastIngs(data.ings)
        setLastConcerns(data.concerns || [])
        runSingleAnalysis(data.lang || "ko", data.ings, data.concerns || [])
      } else if (data.type === "routine" && data.products) {
        setProducts(data.products)
        setTab("routine")
        setLastProducts(data.products)
        runRoutineAnalysis(data.lang || "ko", data.products)
      }
    } catch {
      /* ignore */
    }
  }, [status])

  const analyzeSingle = () => {
    if (status === "unauthenticated") {
      savePending("single")
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=single`,
      })
      return
    }
    setLastIngs(ings)
    setLastConcerns([...concerns])
    runSingleAnalysis(lang, ings, concerns)
  }

  const analyzeRoutine = () => {
    if (status === "unauthenticated") {
      savePending("routine")
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=routine`,
      })
      return
    }
    setLastProducts([...products])
    runRoutineAnalysis(lang, products)
  }

  const analyzeCompare = () => {
    if (status === "unauthenticated") {
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=compare`,
      })
      return
    }
    runCompareAnalysis(lang, compareA, compareB)
  }

  // 언어 전환: 결과 페이지에서 재분석
  const switchLang = (newLang: string) => {
    setLang(newLang)
    try {
      localStorage.setItem("skindit_lang", newLang)
    } catch {
      /* */
    }
    if (phase === "result") {
      if (tab === "single" && sRes && !sRes.error) {
        runSingleAnalysis(newLang, lastIngs, lastConcerns)
      } else if (tab === "routine" && rRes && !rRes.error) {
        runRoutineAnalysis(newLang, lastProducts)
      } else if (tab === "compare" && cRes && !cRes.error) {
        runCompareAnalysis(newLang, compareA, compareB)
      }
    }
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
