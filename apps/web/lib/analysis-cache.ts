/**
 * AI 분석 결과 캐시 (app/api/analyze/route.ts에서 사용)
 * ────────────────────────────────────────────────────────────
 * [왜 필요한가]
 * LLM은 같은 입력에도 매번 조금씩 다르게 답해서, 같은 제품을 다시 분석하면
 * 점수가 92 → 88처럼 흔들린다. 같은 사용자가 같은 입력으로 분석하면
 * 저장해 둔 결과를 그대로 돌려줘 점수를 일관되게 유지한다.
 *
 * [설계]
 * - key = sha256(모델 + temperature + 시스템 프롬프트 + 사용자 입력)
 *   → 성분·고민·피부 타입·언어 중 하나라도 다르면 다른 key (새로 분석)
 *   → 모델이나 프롬프트를 바꾸면 자연히 새 key가 되어 옛 결과를 쓰지 않음
 * - 사용자별 분리: Tier 3 RAG가 "본인" 기록을 참고하므로 결과가 사용자마다 다를 수 있고,
 *   다른 사람의 입력(피부 메모 등)이 섞이지 않게 하기 위함
 * - 30일 지나면 만료: 성분 데이터(식약처 등)가 갱신될 수 있어서
 * - 검증된 결과만 저장: 깨진 응답이 캐시되면 30일 동안 같은 오류가 반복되므로
 *   정상 종료(end_turn) + 순수 JSON.parse 성공 + 필수 필드 존재일 때만 저장
 */
import { createHash } from "crypto"
import { prisma } from "@/lib/prisma"

const TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30일

/** 캐시를 허용하는 결과 필드 (single / routine / compare 분석의 점수 필드) */
export const CACHEABLE_KEYS = ["overall_score", "routine_score", "score_a"] as const
export type CacheableKey = (typeof CACHEABLE_KEYS)[number]

export function isCacheableKey(v: unknown): v is CacheableKey {
  return typeof v === "string" && (CACHEABLE_KEYS as readonly string[]).includes(v)
}

export function buildCacheKey(parts: string[]): string {
  // 구분자(\u0000)로 이어붙여 "ab"+"c"와 "a"+"bc"가 같은 key가 되는 것을 막음
  return createHash("sha256").update(parts.join("\u0000")).digest("hex")
}

/** 만료되지 않은 캐시가 있으면 응답 원문을, 없으면 null */
export async function getCachedAnalysis(
  userId: string,
  key: string
): Promise<string | null> {
  try {
    const row = await prisma.analysisCache.findUnique({
      where: { userId_key: { userId, key } },
    })
    if (!row) return null
    if (Date.now() - row.createdAt.getTime() > TTL_MS) return null
    return row.text
  } catch (err) {
    // 캐시 장애가 분석을 막지 않도록 — 그냥 새로 분석
    console.warn("[analysis-cache] read failed:", err instanceof Error ? err.message : err)
    return null
  }
}

/** 응답이 "그대로 써도 되는" 분석 JSON인지 엄격하게 검사 (jsonrepair 없이) */
export function isValidAnalysisText(text: string, requiredKey: CacheableKey): boolean {
  const cleaned = text.replace(/```json|```/g, "").trim()
  const start = cleaned.indexOf("{")
  if (start < 0) return false
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start))
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      requiredKey in parsed
    )
  } catch {
    return false
  }
}

export async function saveCachedAnalysis(
  userId: string,
  key: string,
  text: string
): Promise<void> {
  try {
    // 만료된 행이 남아 있으면 새 결과로 덮어씀 (createdAt도 갱신)
    await prisma.analysisCache.upsert({
      where: { userId_key: { userId, key } },
      create: { userId, key, text },
      update: { text, createdAt: new Date() },
    })
  } catch (err) {
    console.warn("[analysis-cache] save failed:", err instanceof Error ? err.message : err)
  }
}

/**
 * Anthropic SSE 스트림(클라이언트로 보내는 것과 같은 내용의 복사본)을 끝까지 읽어
 * 텍스트를 모으고, 정상 종료 + 유효한 분석 JSON일 때만 캐시에 저장한다.
 */
export async function cacheFromStream(
  stream: ReadableStream<Uint8Array>,
  userId: string,
  key: string,
  requiredKey: CacheableKey
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  let stopReason: string | null = null
  let hadError = false

  const handle = (event: string) => {
    const dataLine = event.split("\n").find((l) => l.startsWith("data: "))
    if (!dataLine) return
    try {
      const json = JSON.parse(dataLine.slice(6))
      if (json.type === "content_block_delta" && json.delta?.type === "text_delta") {
        text += json.delta.text || ""
      } else if (json.type === "message_delta") {
        stopReason = json.delta?.stop_reason ?? stopReason
      } else if (json.type === "error") {
        hadError = true
      }
    } catch {
      hadError = true // 이벤트 하나라도 깨졌으면 저장하지 않음
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const events = buffer.split("\n\n")
      buffer = events.pop() || ""
      events.forEach(handle)
    }
    buffer += decoder.decode()
    if (buffer.trim()) handle(buffer)
  } catch {
    return // 스트림이 중간에 끊김 — 저장 안 함
  }

  if (hadError || stopReason !== "end_turn") return
  if (!isValidAnalysisText(text, requiredKey)) return
  await saveCachedAnalysis(userId, key, text)
}

/** 캐시된 텍스트를 Anthropic SSE와 같은 형식으로 만들어, 클라이언트 코드를 바꾸지 않고 재사용 */
export function cachedTextToSse(text: string): string {
  const delta = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  }
  return (
    `event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n` +
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  )
}
