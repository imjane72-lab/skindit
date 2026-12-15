/**
 * skindit · AI 호출 클라이언트 래퍼
 * ────────────────────────────────────────────────────────────
 * /api/analyze는 Anthropic의 SSE를 그대로 통과(pass-through)시키므로,
 * 클라이언트에서 SSE를 직접 파싱해 토큰 단위로 누적합니다.
 *
 * [설계 의도]
 * - LLM은 5~10초 걸리는데 한 번에 받으면 그동안 빈 화면 → 사용자 이탈
 * - 토큰 단위로 누적해 loading UI에 흘려보내면, 0.5~1초 안에 첫 글자가 보임
 * - 응답이 다 도착한 뒤에만 JSON.parse → 결과 화면으로 전환
 *
 * [에러 정책]
 * - 서버가 이미 외부 API에 대해 내부 재시도(최대 3회)를 수행하므로,
 *   클라이언트에서 HTTP 상태 기반 재시도는 더 이상 하지 않음 (사용자 대기 시간 단축).
 * - 네트워크 오류(TypeError = fetch 자체 실패)만 1회 재시도 — transient 회복용.
 * - SSE mid-stream 에러는 외부 원문이 사용자에게 노출되지 않도록 안전한 메시지로 치환.
 */
import { jsonrepair } from "jsonrepair"
import { ERROR_MESSAGES } from "@/lib/error-messages"

export const API_HEADERS = {
  "Content-Type": "application/json",
  "x-skindit-client": "web",
}

/**
 * Anthropic SSE 응답을 ReadableStream으로 읽어 텍스트 델타를 누적합니다.
 *
 * SSE 포맷:
 *   event: content_block_delta
 *   data: { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "..." } }
 *   (이벤트 사이 빈 줄 \n\n로 구분)
 *
 * @param res     fetch 응답 (Content-Type: text/event-stream)
 * @param onChunk 토큰이 도착할 때마다 누적 텍스트를 받는 콜백 (UI 점진 표시용)
 * @returns       최종 누적 텍스트 + 에러 메시지(있을 경우)
 */
async function readAnthropicStream(
  res: Response,
  onChunk?: (accumulated: string) => void
): Promise<{ text: string; errorMessage?: string }> {
  if (!res.body) return { text: "", errorMessage: ERROR_MESSAGES.GENERIC }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = "" // 청크 경계에서 잘린 SSE 이벤트를 임시 보관
  let accumulated = "" // 지금까지 받은 텍스트 전체
  let errorMessage: string | undefined

  // 이미 \n\n로 분리된 "완전한" SSE 이벤트 블록 하나를 처리해 텍스트 델타를 누적.
  // isFinal=true는 스트림 종료 후 buffer에 남은 마지막 조각을 flush하는 호출 (잘려 있을 수 있음).
  const processEvent = (event: string, isFinal = false) => {
    const dataLine = event
      .split("\n")
      .find((line) => line.startsWith("data: "))
    if (!dataLine) return
    const payload = dataLine.slice(6).trim()
    if (!payload || payload === "[DONE]") return

    try {
      const json = JSON.parse(payload)
      // 텍스트 토큰만 누적 (message_start, ping 등 제어 이벤트는 무시)
      if (
        json.type === "content_block_delta" &&
        json.delta?.type === "text_delta"
      ) {
        accumulated += json.delta.text || ""
        onChunk?.(accumulated)
      } else if (json.type === "error") {
        // 원본 영문 메시지가 사용자에게 노출되지 않도록 안전한 메시지로 치환.
        // 주로 mid-stream overloaded_error 케이스. 원본은 디버깅용으로 콘솔에만.
        console.error("[stream] Anthropic mid-stream error:", json.error)
        errorMessage =
          json.error?.type === "overloaded_error"
            ? ERROR_MESSAGES.BUSY
            : ERROR_MESSAGES.GENERIC
      }
    } catch {
      // 완전한(\n\n로 닫힌) 이벤트인데도 파싱 실패 = 토큰 유실 후보.
      // 조용히 버리면 누적 텍스트 "중간"이 비어 JSON 구조가 깨짐(분석 에러/점수0 원인) → 가시화.
      // 단, isFinal flush 조각은 스트림이 잘려 끝난 정상 케이스라 무시.
      if (!isFinal) {
        console.warn(
          "[stream] dropped un-parseable SSE event:",
          payload.slice(0, 120)
        )
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    // stream:true로 디코딩해야 멀티바이트(한글)가 청크 경계에서 깨지지 않음
    buffer += decoder.decode(value, { stream: true })

    // SSE 이벤트는 빈 줄(\n\n)로 구분 — 마지막 조각은 다음 청크와 합치기 위해 buffer로 되돌림
    const events = buffer.split("\n\n")
    buffer = events.pop() || ""
    for (const event of events) processEvent(event)
  }

  // 스트림이 \n\n 없이 끝나면 마지막 텍스트 델타가 buffer에 남아 유실될 수 있음 → flush.
  // decoder.decode()(인자 없음)로 미완성 멀티바이트 잔여분도 마저 비움.
  buffer += decoder.decode()
  if (buffer.trim()) processEvent(buffer, true)

  return { text: accumulated, errorMessage }
}

/**
 * JSON 파싱 실패만 따로 식별하기 위한 마커. 외부 catch에서 transient error로 간주하고
 * 재시도하기 위해 일반 Error와 구분.
 */
class JsonParseFailure extends Error {
  constructor(public readonly raw: string) {
    super("Failed to parse Claude JSON response")
  }
}

/**
 * 잘리거나(truncated) 일부 깨진(malformed) Claude JSON 응답을 최대한 복구한다.
 *
 * [복구 단계]
 *   1) 그대로 파싱
 *   2) jsonrepair로 미닫힘 보강 후 파싱 (중첩 객체/배열 닫힘 누락 등)
 *   3) 끝에서부터 닫힘 토큰(`}` `]` `"`) 위치를 후보로 잡아 조금씩 잘라가며 jsonrepair 재시도.
 *      → max_tokens 한도로 응답 끝이 잘렸거나(truncation) 문자열 중간이 깨진 경우,
 *        깨진 꼬리를 버리고 그 앞의 "가장 긴 유효 구간"만 살려낸다.
 *        분석 JSON은 앞 필드(점수·코멘트·주요 성분)부터 채워지므로 꼬리를 버려도 핵심은 보존된다.
 *
 * 모든 단계 실패 시 throw → 호출부가 재시도/에러 메시지로 처리.
 */
function recoverJson(raw: string): ReturnType<typeof JSON.parse> {
  try {
    return JSON.parse(raw)
  } catch {
    /* 1단계 실패 → 2단계로 */
  }
  try {
    return JSON.parse(jsonrepair(raw))
  } catch {
    /* 2단계 실패 → 3단계로 */
  }
  // 3단계: 끝에서부터 닫힘 토큰을 후보로 잘라가며 복구 시도 (가장 긴 유효 구간 우선)
  for (let end = raw.length - 1; end > 50; end--) {
    const ch = raw[end]
    if (ch !== "}" && ch !== "]" && ch !== '"') continue
    try {
      return JSON.parse(jsonrepair(raw.slice(0, end + 1)))
    } catch {
      /* 이 후보 실패 → 더 앞쪽 후보로 */
    }
  }
  throw new Error("Unrecoverable JSON after repair attempts")
}

/** 배열·문자열·null이 아닌 일반 객체인지 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/**
 * Claude가 JSON 앞에 "분석해볼게요!" 같은 문장을 붙인 경우 첫 `{`부터 잘라낸다.
 * 끝은 자르지 않는다 — 잘린(truncated) 응답 복구는 recoverJson이 맡는다.
 */
function extractJsonStart(text: string): string {
  const start = text.indexOf("{")
  return start > 0 ? text.slice(start) : text
}

/**
 * 분석 결과를 JSON으로 받아오는 메인 호출.
 * Claude는 JSON 스키마에 맞춰 응답하지만, max_tokens 한도에 걸려
 * 끝부분이 잘리는 경우가 있어 복구 전략을 적용합니다.
 *
 * [JSON 파싱 복구 — 응답 1회 내]
 *   1) 정상 파싱 시도
 *   2) 잘린 위치를 추측해 닫는 괄호 보강 후 재파싱
 *
 * [재시도 정책 — 호출 자체를 다시]
 *   - HTTP 상태 기반 재시도는 클라이언트에서 하지 않음
 *     (서버가 외부 API에 내부 재시도를 이미 수행 — 중복 대기 방지)
 *   - JSON 파싱 실패: Claude가 truncated/malformed 응답을 줬을 가능성. 1회 재시도.
 *   - 네트워크 TypeError: fetch 자체 실패 시 1회 재시도
 *
 * @param sys     system prompt
 * @param usr     user message
 * @param onChunk SSE 토큰이 도착할 때마다 누적 텍스트 콜백 (loading UI용, 선택)
 * @param requiredKey 결과 객체에 꼭 있어야 하는 필드 (예: "overall_score"). 없으면 깨진 응답으로 보고 재시도
 */
export async function callAI(
  sys: string,
  usr: string,
  onChunk?: (partial: string) => void,
  requiredKey?: string
): Promise<ReturnType<typeof JSON.parse>> {
  const RETRIES = 1
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: API_HEADERS,
        // cacheKey: 서버가 같은 입력의 결과를 저장·재사용할 때 검증할 필수 필드 (점수 일관성)
        body: JSON.stringify({ system: sys, user: usr, cacheKey: requiredKey }),
      })

      // 서버는 SSE 시작 전 에러를 JSON으로 차단 → Content-Type으로 분기
      const contentType = res.headers.get("content-type") || ""
      if (!res.ok || contentType.includes("application/json")) {
        const errBody = await res.json().catch(() => ({}))
        // 서버는 안전한 한국어 메시지를 보내도록 보장됨. 누락 시에만 fallback.
        throw new Error(errBody.error?.message || ERROR_MESSAGES.GENERIC)
      }

      // SSE 본문을 토큰 단위로 누적 (onChunk가 있으면 UI에 실시간 전달)
      const { text, errorMessage } = await readAnthropicStream(res, onChunk)
      if (errorMessage) throw new Error(errorMessage)

      // Claude가 ```json 코드펜스로 감싸는 경우가 있어 제거 후 파싱.
      // max_tokens 한도로 끝이 잘리거나(truncation) 문자열이 깨진 경우까지
      // recoverJson이 단계적으로 복구 (마지막엔 유효 구간만 살림).
      const raw = extractJsonStart(text.replace(/```json|```/g, "").trim())
      let parsed: unknown
      try {
        parsed = recoverJson(raw)
      } catch {
        // 복구 단계까지 모두 실패 — 재시도 가능하도록 마커 에러로 외부 catch에 위임
        throw new JsonParseFailure(raw)
      }
      // jsonrepair는 일반 문장도 "문자열"로, 문장+JSON은 "배열"로 바꿔 파싱에 성공시킨다.
      // 그대로 넘기면 점수 0·빈 결과 화면이 뜨므로, 분석 객체가 아니면 실패로 처리해 재시도한다.
      if (
        !isPlainObject(parsed) ||
        (requiredKey !== undefined && !(requiredKey in parsed))
      ) {
        throw new JsonParseFailure(raw)
      }
      return parsed
    } catch (e) {
      // 재시도 대상 — 네트워크 blip이거나 모델 응답이 깨진 경우
      const retryable = e instanceof TypeError || e instanceof JsonParseFailure
      if (attempt < RETRIES && retryable) {
        if (e instanceof JsonParseFailure) {
          // 진단용: 잘림(truncation)이면 recoverJson이 복구하므로 여기까지 온 건 "중간 깨짐"
          // 신호. 어디서 깨졌는지 보려면 전체 raw가 필요해 slice 없이 통째로 남긴다.
          console.warn(
            `[callAI] JSON parse failed (attempt ${attempt}), retrying. length=${e.raw.length}\n--- RAW START ---\n${e.raw}\n--- RAW END ---`
          )
        }
        await new Promise((r) => setTimeout(r, 800))
        continue
      }
      // 재시도 끝까지 실패 — 사용자에겐 분류된 메시지로
      if (e instanceof TypeError) throw new Error(ERROR_MESSAGES.NETWORK)
      if (e instanceof JsonParseFailure) {
        // 재시도까지 실패 — 전체 raw + 길이를 통째로 남겨 깨진 지점을 정확히 특정.
        console.error(
          `[callAI] Final JSON parse failure. length=${e.raw.length}\n--- FULL RAW START ---\n${e.raw}\n--- FULL RAW END ---`
        )
        throw new Error(ERROR_MESSAGES.GENERIC)
      }
      throw e
    }
  }
  throw new Error(ERROR_MESSAGES.NETWORK)
}

/**
 * 분석 결과를 raw 텍스트로 받아오는 호출.
 * JSON 파싱이 필요 없는 곳(트렌드 성분 설명, 짧은 요약 등)에서 사용.
 * SSE를 끝까지 읽어 누적 텍스트만 반환합니다.
 *
 * 재시도 정책은 callAI와 동일 (네트워크 오류만 1회 재시도).
 */
export async function callAIText(sys: string, usr: string): Promise<string> {
  const NETWORK_RETRIES = 1
  for (let attempt = 0; attempt <= NETWORK_RETRIES; attempt++) {
    try {
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({ system: sys, user: usr }),
      })

      const contentType = res.headers.get("content-type") || ""
      if (!res.ok || contentType.includes("application/json")) {
        const errBody = await res.json().catch(() => ({}))
        throw new Error(errBody.error?.message || ERROR_MESSAGES.GENERIC)
      }

      const { text, errorMessage } = await readAnthropicStream(res)
      if (errorMessage) throw new Error(errorMessage)
      return text.trim()
    } catch (e) {
      if (attempt < NETWORK_RETRIES && e instanceof TypeError) {
        await new Promise((r) => setTimeout(r, 800))
        continue
      }
      if (e instanceof TypeError) throw new Error(ERROR_MESSAGES.NETWORK)
      throw e
    }
  }
  throw new Error(ERROR_MESSAGES.NETWORK)
}
