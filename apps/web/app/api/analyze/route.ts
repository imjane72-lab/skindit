/**
 * /api/analyze
 * ────────────────────────────────────────────────────────────
 * Claude API에 성분 분석을 위임하고, 결과를 SSE 스트림으로 그대로 통과시킵니다.
 *
 * [설계 의도]
 * - LLM 응답은 5~10초 걸리는데, 한 번에 받으면 그동안 빈 화면이 노출됨
 * - stream:true로 토큰 단위로 흘려보내면 클라이언트가 0.5~1초 안에 첫 글자를
 *   받기 시작하므로, 사용자는 "진행 중"임을 즉시 인지할 수 있음
 * - 서버는 SSE를 가공하지 않고 그대로 통과(pass-through)시켜 latency 최소화
 *
 * [3-Tier RAG]
 *   Tier 1 — 자체 큐레이션 성분 DB (클라이언트에서 prompt에 합성됨)
 *   Tier 2 — 식약처 MFDS API (서버에서 prompt에 합성, 본 라우트)
 *   Tier 3 — pgvector 유사 분석 회수 (본인 히스토리 한정, 본 라우트)
 *   세 출처를 같은 prompt에 결합하고 Claude Haiku 4.5가 generation.
 *
 * [흐름]
 * 1) Rate Limit 검사 (IP 기준 분당 5회, 일일 50회 — 인스턴스별 메모리, 1차 방어)
 * 1-1) 로그인 확인 + 사용자별 일일 사용 횟수 차감 (DB + 비관적 락 — lib/usage-limit.ts)
 *      Claude 호출이 실패하면 차감을 되돌림(refund)
 * 2) 입력에서 성분명 추출
 * 3) Tier 2(MFDS) + Tier 3(pgvector) 병렬 retrieval
 * 4) 두 컨텍스트를 user message에 합쳐 Claude로 전달
 * 5) Anthropic 응답 본문(SSE)을 Response 객체에 그대로 실어 반환
 *
 * [점수 일관성]
 * - temperature 0: 매번 가장 확률 높은 답을 골라 같은 입력의 결과 흔들림을 줄임
 * - 결과 캐시(lib/analysis-cache.ts): 같은 사용자 + 같은 입력이면 저장된 결과를 그대로 반환
 *   (캐시 적중 시 Claude를 부르지 않으므로 사용 횟수도 차감하지 않음)
 */
import { NextRequest, NextResponse, after } from "next/server";
import { auth } from "@/lib/auth";
import { getMfdsContext } from "@/lib/mfds-api";
import {
  generateEmbedding,
  searchSimilar,
  buildEmbeddingText,
  type SimilarResult,
} from "@/lib/embedding";
import { ERROR_MESSAGES, mapAnthropicError } from "@/lib/error-messages";
import { consumeDailyUsage, refundUsage } from "@/lib/usage-limit";
import {
  buildCacheKey,
  cacheFromStream,
  cachedTextToSse,
  getCachedAnalysis,
  isCacheableKey,
  type CacheableKey,
} from "@/lib/analysis-cache";

export const dynamic = "force-dynamic"

const MODEL = "claude-haiku-4-5-20251001";
// 0 = 가장 확률 높은 답만 선택 → 같은 입력에 같은(에 가까운) 결과. 기본값 1.0은 매번 점수가 흔들림
const TEMPERATURE = 0;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
};

/* ────────────────────────────────────────────────────────────
 * Rate Limiter — IP 기반 메모리 카운터
 * Vercel Serverless 환경 특성상 인스턴스마다 카운트가 분리되지만,
 * 1분/하루 단위 단순 차단 용도로는 충분.
 * 정밀한 제한이 필요해지면 Upstash Redis 등 외부 스토리지로 이전 예정.
 * ──────────────────────────────────────────────────────────── */
const WINDOW_MS = 60 * 1000; // 1분
const MAX_PER_WINDOW = 5;    // IP당 1분에 5회
const DAILY_LIMIT = 50;      // IP당 하루 50회

const hits = new Map<string, { count: number; reset: number }>();
const daily = new Map<string, { count: number; reset: number }>();

function rateLimit(ip: string): { ok: boolean; msg?: string } {
  const now = Date.now();

  // 분당 제한
  const w = hits.get(ip);
  if (!w || now > w.reset) {
    hits.set(ip, { count: 1, reset: now + WINDOW_MS });
  } else {
    w.count++;
    if (w.count > MAX_PER_WINDOW) {
      return { ok: false, msg: ERROR_MESSAGES.RATE_LIMIT_PER_MINUTE };
    }
  }

  // 일일 제한
  const dayMs = 24 * 60 * 60 * 1000;
  const d = daily.get(ip);
  if (!d || now > d.reset) {
    daily.set(ip, { count: 1, reset: now + dayMs });
  } else {
    d.count++;
    if (d.count > DAILY_LIMIT) {
      return { ok: false, msg: ERROR_MESSAGES.RATE_LIMIT_PER_DAY };
    }
  }

  return { ok: true };
}

/* ────────────────────────────────────────────────────────────
 * Tier 3 RAG — 본인 히스토리 유사 분석 회수
 *
 * [정책]
 * - userId 스코프: 다른 사용자 데이터 절대 노출 안 함 (프라이버시)
 * - 유사도 임계값(0.7): 노이즈 차단. 0.7 미만은 사실상 무관한 분석으로 판단해 컨텍스트 제외
 * - 최대 3건: prompt 부피와 generation 품질 균형
 * - 콜드스타트(첫 분석) 시 자동으로 빈 결과 → 컨텍스트 미주입 → 분석 흐름 영향 없음
 * ──────────────────────────────────────────────────────────── */
const SIMILARITY_THRESHOLD = 0.7;
const TIER3_TOP_K = 3;

function formatTier3Context(similar: SimilarResult[]): string {
  const valid = similar.filter(s => s.similarity >= SIMILARITY_THRESHOLD).slice(0, TIER3_TOP_K);
  if (valid.length === 0) return "";

  const lines = valid.map((s, i) => {
    const rj = (s.result_json ?? {}) as Record<string, unknown>;
    const rawComment =
      (rj.overall_comment as string | undefined) ||
      (rj.routine_comment as string | undefined) ||
      (rj.summary as string | undefined) ||
      "";
    const comment = String(rawComment).replace(/\s+/g, " ").trim().substring(0, 120);
    const concerns = s.concerns.length > 0 ? s.concerns.join(", ") : "없음";
    const daysAgo = Math.floor((Date.now() - new Date(s.created_at).getTime()) / 86400000);
    return `#${i + 1} [유사도 ${s.similarity.toFixed(2)}, ${daysAgo}일 전] 점수 ${s.score}/100 · 우려: ${concerns}${comment ? ` · 코멘트: "${comment}"` : ""}`;
  });

  return [
    "",
    "",
    "[Tier 3 — 본 사용자의 유사 분석 기록]",
    "이 사용자가 과거에 유사한 성분 조합을 분석한 적이 있어요. 일관된 추천을 위한 참고용이며,",
    "현재 분석은 새 입력 기준으로 독립 판단하세요. (과거 점수에 끌려가지 마세요.)",
    ...lines,
  ].join("\n");
}

async function getTier3Context(
  userId: string | null,
  ingredientNames: string[],
  concerns: string[],
): Promise<string> {
  if (!userId || ingredientNames.length === 0) return "";
  try {
    const queryText = buildEmbeddingText(ingredientNames.join(", "), concerns, 0);
    const embedding = await generateEmbedding(queryText);
    const similar = await searchSimilar(embedding, userId, 5);
    return formatTier3Context(similar);
  } catch (err) {
    // 외부 API 장애가 분석을 막지 않도록 격리. Tier 1·2만으로도 분석은 동작.
    console.warn("[analyze] Tier 3 retrieval skipped:", err instanceof Error ? err.message : err);
    return "";
  }
}

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const limit = rateLimit(ip);
  if (!limit.ok) {
    return NextResponse.json(
      { error: { message: limit.msg } },
      { status: 429 }
    );
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("[analyze] ANTHROPIC_API_KEY is not configured");
    return NextResponse.json(
      { error: { message: ERROR_MESSAGES.SERVICE_UNAVAILABLE } },
      { status: 500 }
    );
  }

  /* 로그인 필수 — 사용자 단위 일일 사용 제한(비용 상한)을 적용하려면 사용자 식별이 필요.
   * (비로그인은 원래 클라이언트에서 차단되지만, 서버에서도 강제해 직접 호출로 우회하는 것을 막음) */
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: { message: ERROR_MESSAGES.LOGIN_REQUIRED } },
      { status: 401 }
    );
  }

  const body = await req.json();
  const { system, user, cacheKey } = body as {
    system: string;
    user: string;
    cacheKey?: unknown; // 분석 결과의 필수 필드명 — 있을 때만 캐시 사용 (single/routine/compare)
  };
  if (typeof system !== "string" || typeof user !== "string" || !user.trim()) {
    return NextResponse.json(
      { error: { message: ERROR_MESSAGES.GENERIC } },
      { status: 400 }
    );
  }

  /* 같은 사용자가 같은 입력으로 분석했던 결과가 있으면 그대로 반환 → 점수 일관성.
   * Claude를 부르지 않으므로 사용 횟수도 차감하지 않는다. */
  const cache = isCacheableKey(cacheKey)
    ? { requiredKey: cacheKey, key: buildCacheKey([MODEL, String(TEMPERATURE), system, user]) }
    : null;
  if (cache) {
    const cached = await getCachedAnalysis(userId, cache.key);
    if (cached) {
      return new Response(cachedTextToSse(cached), {
        headers: { ...SSE_HEADERS, "X-Analysis-Cache": "hit" },
      });
    }
  }

  /* 일일 사용 횟수 차감 (비관적 락 — lib/usage-limit.ts).
   * Claude 호출 전에 차감하고, 호출이 실패하면 refundUsage로 되돌린다. */
  const usage = await consumeDailyUsage(userId, "analysis");
  if (!usage.ok) {
    const [message, status] =
      usage.reason === "limit_exceeded" ? [ERROR_MESSAGES.DAILY_USAGE_LIMIT, 429]
      : usage.reason === "busy" ? [ERROR_MESSAGES.BUSY, 429]
      : [ERROR_MESSAGES.LOGIN_REQUIRED, 401];
    return NextResponse.json({ error: { message } }, { status });
  }

  try {
    return await callClaude(apiKey, system, user, userId, usage.usageId, cache);
  } catch (err) {
    // 네트워크 예외 등 예상 못 한 실패 — 차감을 되돌리고 그대로 전파
    await refundUsage(usage.usageId);
    throw err;
  }
}

async function callClaude(
  apiKey: string,
  system: string,
  user: string,
  userId: string,
  usageId: string,
  cache: { requiredKey: CacheableKey; key: string } | null,
): Promise<Response> {

  /* 입력에서 성분명을 추출해 MFDS 조회 키로 사용.
   * (1,2-헥산다이올처럼 숫자 사이 콤마는 보호 후 다시 복원,
   *  특수문자만 있는 토큰은 제거, 최대 10개로 컷.) */
  let names: string[] = [];
  if (user.includes("Ingredients") || user.includes("성분")) {
    const ingredientLine = user.split(/Ingredients?:|\n성분/).pop() || user;
    names = ingredientLine
      .replace(/(\d),(\d)/g, "$1COMMA$2")
      .split(",")
      .map(s => s.replace(/COMMA/g, ",").trim())
      .filter(s => s.length > 1 && /[가-힣a-zA-Z]/.test(s))
      .slice(0, 10);
  } else {
    // "Ingredients:" 형식이 아닌 자유 텍스트(예: 채팅) → 알려진 성분명 패턴으로 fallback
    const knownPatterns = /나이아신아마이드|레티놀|판테놀|히알루론산|세라마이드|비타민C|비타민E|알부틴|아데노신|글리세린|살리실산|글리콜산|아스코빅|토코페롤|펩타이드|티트리|알란토인|센텔라|병풀|스쿠알란|징크옥사이드|부틸렌글라이콜/g;
    const matches = user.match(knownPatterns);
    if (matches) names = [...new Set(matches)].slice(0, 5);
  }

  /* concerns도 함께 추출 — Tier 3 임베딩 텍스트가 저장 시점(buildEmbeddingText)과
   * 같은 형식이어야 동일 벡터 공간에서 의미 있는 유사도가 나옴. */
  let concerns: string[] = [];
  const concernsMatch = user.match(/Concerns?:\s*([^\n]+)/i);
  if (concernsMatch && concernsMatch[1]) {
    concerns = concernsMatch[1]
      .split(",")
      .map(s => s.trim())
      .filter(s => s.length > 0 && s.toLowerCase() !== "none");
  }

  /* Tier 3 RAG는 본인 히스토리에서 유사 분석을 회수해 prompt에 결합 (POST에서 로그인 강제). */

  /* Tier 2(MFDS) + Tier 3(pgvector) 병렬 retrieval.
   * 두 외부 의존성은 서로 독립적이라 동시에 fetch해 latency를 최소화.
   * 어느 쪽이든 실패해도 빈 문자열로 fallback해서 분석은 계속 진행
   * (Tier 1 자체 DB는 클라이언트에서 이미 prompt에 합성되어 들어옴).
   *
   * Tier 3는 "성분 분석" 플로우에서만 동작. 다이어리 팁 같은 다른 사용처도
   * /api/analyze를 공유하므로, "Ingredients:" 마커가 있는 본격 분석 입력에만 한정해
   * 무관한 컨텍스트 오염을 막음. */
  const isAnalysisFlow = /Ingredients?:/i.test(user);
  const mfdsPromise = names.length > 0
    ? getMfdsContext(names).catch(() => "")
    : Promise.resolve("");
  const tier3Promise = isAnalysisFlow
    ? getTier3Context(userId, names, concerns)
    : Promise.resolve("");

  const reqHeaders = {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  };

  const [mfdsContext, tier3Context] = await Promise.all([mfdsPromise, tier3Promise]);

  /* 최대 3회 시도(초기 1회 + 재시도 2회) · 500/429에만 재시도.
   * 백오프는 지수(2^n초) + equal jitter 적용:
   *   - 지수: Anthropic overloaded_error는 30초~1분 지속될 수 있어 단순 선형보다
   *     마지막 대기를 길게 가져가는 게 회복 시점에 시도할 확률이 높음
   *     (Anthropic 공식 권장 패턴).
   *   - equal jitter: base의 50%~100% 랜덤 적용. 향후 다중 클라이언트가 동시
   *     retry할 때 thundering herd로 외부 API 부하가 몰리는 걸 방지.
   * 응답은 Anthropic SSE 본문을 Response에 그대로 실어 반환(pass-through).
   * 서버가 가공하지 않으므로 추가 latency 없음. */
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({
        model: MODEL,
        temperature: TEMPERATURE,
        // 분석 결과 JSON은 점수/주목/주의/안전/콤보/가이드 등으로 길어 truncation
        // 빈도 높음. Haiku 4.5 출력 한계는 64K이며, concern_analysis 중간에서
        // 잘리는 사례가 8K로도 재발해 16K로 상향. jsonrepair는 2차 방어로 유지.
        max_tokens: 16000,
        system,
        stream: true,
        messages: [{ role: "user", content: user + mfdsContext + tier3Context }],
      }),
    });

    if (!res.ok || !res.body) {
      const errBody = await res.json().catch(() => ({}));
      const status = res.status;
      if ((status >= 500 || status === 429) && attempt < 2) {
        // 지수 백오프 + equal jitter: 1~2초(attempt 0), 2~4초(attempt 1)
        const baseMs = 1000 * Math.pow(2, attempt);
        const delay = baseMs / 2 + Math.random() * (baseMs / 2);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      // 원본 Anthropic 에러는 서버 로그에만 남기고, 사용자에게는 안전한 한국어 메시지만 노출
      console.error("[analyze] Anthropic error:", status, errBody);
      const userMessage = mapAnthropicError(status, errBody.error);
      // 5xx 계열은 503으로, 그 외는 502(Bad Gateway — 외부 의존성 문제)로 통일
      const responseStatus = status >= 500 ? 503 : 502;
      await refundUsage(usageId); // 분석을 못 받았으니 횟수 차감 취소
      return NextResponse.json(
        { error: { message: userMessage } },
        { status: responseStatus }
      );
    }

    /* SSE 헤더로 클라이언트가 토큰 단위 누적 표시 가능하게 함.
     * - text/event-stream: SSE 표준 MIME
     * - no-cache, no-transform: Vercel/CDN의 buffering 방지 (실시간성 유지)
     * - keep-alive: 긴 응답 동안 커넥션 유지 */
    if (!cache) return new Response(res.body, { headers: SSE_HEADERS });

    /* 스트림을 둘로 복사(tee): 하나는 그대로 클라이언트로(지연 없음),
     * 하나는 서버가 끝까지 읽어 정상 결과일 때만 캐시에 저장.
     * after(): 응답을 보낸 뒤에도 저장 작업이 끝날 때까지 함수가 살아 있게 함 (Vercel). */
    const [toClient, toCache] = res.body.tee();
    after(() => cacheFromStream(toCache, userId, cache.key, cache.requiredKey));
    return new Response(toClient, { headers: SSE_HEADERS });
  }

  await refundUsage(usageId);
  return NextResponse.json(
    { error: { message: ERROR_MESSAGES.SERVICE_OUTAGE } },
    { status: 503 }
  );
}
