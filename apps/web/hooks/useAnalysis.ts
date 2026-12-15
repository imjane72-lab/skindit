"use client"

import { useState, useEffect } from "react"
import { signIn } from "next-auth/react"
import { getIngredientContext } from "@/lib/ingredient-db"
import { callAI } from "@/lib/api"
import { CONCERNS } from "@/constants/skin-data"
import type {
  SingleRes,
  RoutineRes,
  CompareRes,
  Product,
} from "@/types/analysis"
import { sanitizeAnalysisResult } from "@/lib/safe-data"
import {
  singleSystemPrompt,
  routineSystemPrompt,
  compareSystemPrompt,
  buildProfileContext,
} from "@/lib/analysis-prompts"

const tl = (l: string, ko: string, en: string) => (l === "ko" ? ko : en)

interface UseAnalysisArgs {
  /** NextAuth 세션 상태 — 분석 인증 게이트 + 히스토리 저장 여부 결정 */
  status: string
  /** 로그인 프로필: 분석 프롬프트에 주입할 피부 타입/메모 */
  profileSkinTypes: string[]
  profileNote: string
  /** 결과/대기 복원 시 활성 탭을 맞추기 위해 page의 setTab을 주입받음 */
  setTab: (id: string) => void
}

/**
 * 성분 분석 도메인 로직 훅.
 *
 * page.tsx에 인라인돼 있던 "분석 머리"(단일/루틴/비교 실행, 결과·로딩 상태,
 * 히스토리 저장, 결과 복원, 언어 전환 재분석)를 한곳으로 모은 것.
 * page는 폼 값을 호출 시점 인자로 넘기고, 결과 상태를 받아 화면에 위임한다.
 *
 * ⚠️ Phase 2b에서 page.tsx로부터 "로직 변경 없이 위치만" 옮긴 코드다.
 *    프롬프트·히스토리·세션 동작이 바뀌지 않도록 본문을 verbatim 유지했고,
 *    클로저로 읽던 값(profile/productName/compareName 등)만 인자·주입으로 배선했다.
 */
export function useAnalysis({
  status,
  profileSkinTypes,
  profileNote,
  setTab,
}: UseAnalysisArgs) {
  const [phase, setPhase] = useState("setup")
  const [sRes, setSRes] = useState<SingleRes | null>(null)
  const [rRes, setRRes] = useState<RoutineRes | null>(null)
  const [cRes, setCRes] = useState<CompareRes | null>(null)
  const [historyId, setHistoryId] = useState<string | null>(null)
  // 스트리밍 진행 중 텍스트 (loading 화면에 표시)
  const [streamingPreview, setStreamingPreview] = useState("")
  // 언어 전환 시 재분석을 위한 마지막 입력값 보관
  const [lastIngs, setLastIngs] = useState("")
  const [lastConcerns, setLastConcerns] = useState<string[]>([])
  const [lastProducts, setLastProducts] = useState<Product[]>([])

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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

  // 로그인 사용자에 한해 분석 기록을 비동기 저장하고 응답 id를 historyId에 보관.
  // 비로그인이면 historyId만 초기화하고 전송하지 않는다. (단일/루틴/비교 분석의 공통 로직)
  const postHistory = (body: Record<string, unknown>) => {
    setHistoryId(null)
    if (status !== "authenticated") return
    fetch("/api/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.id) setHistoryId(d.id)
      })
      .catch(() => {})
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
    textB: string,
    inputNameA: string,
    inputNameB: string
  ) => {
    setPhase("loading")
    setStreamingPreview("")
    const sys = compareSystemPrompt(useLang)
    const profileCtx = buildProfileContext(
      profileSkinTypes,
      profileNote,
      "이 피부 타입에 더 맞는 제품을 추천해주세요!"
    )
    const nameA = inputNameA || "제품 1"
    const nameB = inputNameB || "제품 2"
    try {
      const raw = await callAI(
        sys,
        `${nameA} 성분:\n${textA}\n\n${nameB} 성분:\n${textB}${profileCtx}${getIngredientContext([...textA.split(","), ...textB.split(",")].map((s) => s.trim()).filter(Boolean))}\n\n※ A/B 대신 "${nameA}", "${nameB}" 이름으로 대답해주세요.`,
        (partial) => setStreamingPreview(partial),
        "score_a"
      )
      sanitizeAnalysisResult(raw)
      const enriched = { ...raw, compareNameA: nameA, compareNameB: nameB }
      setCRes(enriched)
      saveResultState("compare", null, null, enriched)
      // 분석 기록 저장
      postHistory({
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
      })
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
    concernIds: string[],
    productName: string
  ) => {
    setPhase("loading")
    setStreamingPreview("")
    const cl = concernIds
      .map((id) => CONCERNS.find((c) => c.id === id))
      .map((c) => (c ? tl(useLang, c.ko, c.en) : ""))
      .join(", ")
    const sys = singleSystemPrompt(useLang)
    const profileCtx = buildProfileContext(
      profileSkinTypes,
      profileNote,
      "이 피부 타입 기준으로 분석해주세요! 예: 민감성이면 자극 성분 더 엄격하게, 지성이면 유분 많은 성분 주의"
    )
    try {
      const raw = await callAI(
        sys,
        `Concerns:${cl || "none"}${profileCtx}\nIngredients:\n${ingredientText}${getIngredientContext(
          ingredientText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        )}`,
        (partial) => setStreamingPreview(partial),
        "overall_score"
      )
      sanitizeAnalysisResult(raw)
      // 헤더 표시용 제품 이름을 결과 객체에 포함시켜 새로고침 후에도 유지
      const enriched = { ...raw, productName: productName || undefined }
      setSRes(enriched)
      saveResultState("single", enriched, null, null)
      // 로그인 시 히스토리 저장
      postHistory({
        type: "SINGLE",
        ingredients: productName
          ? `[${productName}] ${ingredientText}`
          : ingredientText,
        concerns: concernIds,
        score: raw.overall_score || 0,
        resultJson: { ...raw, productName: productName || undefined },
        lang: useLang,
      })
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
    const profileCtx = buildProfileContext(
      profileSkinTypes,
      profileNote,
      "이 피부 타입 기준으로 분석!"
    )
    try {
      const raw = await callAI(
        sys,
        `${filled.length} product routine:${profileCtx}\n\n${list}${getIngredientContext(
          filled.flatMap((p) =>
            p.ingredients
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )}`,
        (partial) => setStreamingPreview(partial),
        "routine_score"
      )
      sanitizeAnalysisResult(raw)
      if (raw.routine_score && (raw.routine_score as number) <= 10)
        raw.routine_score = (raw.routine_score as number) * 10
      const routineNames = filled.map((p) => p.name).filter(Boolean)
      const enriched = { ...raw, productNames: routineNames }
      setRRes(enriched)
      saveResultState("routine", null, enriched, null)
      // 로그인 시 히스토리 저장
      postHistory({
        type: "ROUTINE",
        ingredients: list,
        concerns: [],
        score: raw.routine_score || 0,
        resultJson: raw,
        lang: useLang,
      })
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
  const savePending = (data: Record<string, unknown>) => {
    if (typeof window === "undefined") return
    sessionStorage.setItem("skindit_pending", JSON.stringify(data))
  }

  const analyzeSingle = ({
    lang,
    ings,
    concerns,
    productName,
  }: {
    lang: string
    ings: string
    concerns: string[]
    productName: string
  }) => {
    if (status === "unauthenticated") {
      savePending({ type: "single", ings, concerns, lang })
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=single`,
      })
      return
    }
    setLastIngs(ings)
    setLastConcerns([...concerns])
    runSingleAnalysis(lang, ings, concerns, productName)
  }

  const analyzeRoutine = ({
    lang,
    products,
  }: {
    lang: string
    products: Product[]
  }) => {
    if (status === "unauthenticated") {
      savePending({ type: "routine", products, lang })
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=routine`,
      })
      return
    }
    setLastProducts([...products])
    runRoutineAnalysis(lang, products)
  }

  const analyzeCompare = ({
    lang,
    compareA,
    compareB,
    compareNameA,
    compareNameB,
  }: {
    lang: string
    compareA: string
    compareB: string
    compareNameA: string
    compareNameB: string
  }) => {
    if (status === "unauthenticated") {
      signIn(undefined, {
        callbackUrl: `${window.location.pathname}?tab=compare`,
      })
      return
    }
    runCompareAnalysis(lang, compareA, compareB, compareNameA, compareNameB)
  }

  // 언어 전환 시 결과 페이지에서 현재 탭 분석을 새 언어로 재실행.
  // (lang/localStorage 갱신은 page가, 재분석 dispatch는 여기가 담당)
  const reanalyze = (
    newLang: string,
    ctx: {
      tab: string
      productName: string
      compareA: string
      compareB: string
      compareNameA: string
      compareNameB: string
    }
  ) => {
    if (phase !== "result") return
    if (ctx.tab === "single" && sRes && !sRes.error) {
      runSingleAnalysis(newLang, lastIngs, lastConcerns, ctx.productName)
    } else if (ctx.tab === "routine" && rRes && !rRes.error) {
      runRoutineAnalysis(newLang, lastProducts)
    } else if (ctx.tab === "compare" && cRes && !cRes.error) {
      runCompareAnalysis(
        newLang,
        ctx.compareA,
        ctx.compareB,
        ctx.compareNameA,
        ctx.compareNameB
      )
    }
  }

  return {
    phase,
    sRes,
    rRes,
    cRes,
    streamingPreview,
    historyId,
    analyzeSingle,
    analyzeRoutine,
    analyzeCompare,
    reanalyze,
    retry,
    reset,
  }
}
