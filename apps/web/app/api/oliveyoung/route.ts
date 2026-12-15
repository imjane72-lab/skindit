/**
 * /api/oliveyoung
 * ────────────────────────────────────────────────────────────
 * 올리브영 제품 검색 → 전성분 자동 추출 API
 *
 * [구현 전략]
 *   직접 puppeteer로 크롤링하지 않고 ScrapingBee 외부 서비스를 미들맨으로 사용.
 *
 *   이전엔 Vercel Serverless에서 puppeteer + stealth 플러그인으로 직접 크롤링했지만
 *   아래 한계가 누적되어 ScrapingBee 위임으로 전환:
 *
 *   1) Vercel Serverless의 데이터센터 IP가 Cloudflare에 차단됨
 *   2) puppeteer-extra-stealth가 dynamic require로 17개 evasion을 끌어쓰는데
 *      pnpm 모노레포 + Vercel NFT 환경에서 transitive deps 추적이 불안정
 *   3) Cloudflare가 봇 탐지 정책을 지속적으로 강화 → 군비경쟁 부담
 *
 *   ScrapingBee는 레지덴셜 IP 풀과 Cloudflare 우회 인프라를 SaaS로 제공하므로
 *   복잡한 의존성 없이 fetch 한 번으로 동일 결과를 얻을 수 있음.
 *
 * [전체 흐름]
 *   1) 검색 결과 페이지를 ScrapingBee에 위임해 렌더링된 HTML 받기
 *   2) HTML에서 첫 번째 제품 카드 정보(URL/이름/브랜드) 추출
 *   3) 상세 페이지를 다시 ScrapingBee로 받기 (JS 렌더링 + 펼침 대기 옵션)
 *   4) 전성분 라벨 후보("모든 성분"/"전성분"/"주요성분"/...)로 텍스트 슬라이스
 *
 * [실패 시 응답]
 *   - SCRAPINGBEE_API_KEY 미설정 → 500 + 안내 메시지
 *   - 검색 결과 0건 → 404 + "검색 결과가 없습니다"
 *   - 제품은 찾았으나 성분 추출 실패 → 200 + ingredients:null + message
 *   - ScrapingBee 자체 에러 → 502
 */
import { NextRequest, NextResponse } from "next/server"
import { PrismaClient } from "@prisma/client"
import { auth } from "@/lib/auth"
import { ERROR_MESSAGES } from "@/lib/error-messages"
import { consumeDailyUsage, refundUsage } from "@/lib/usage-limit"

const prisma = new PrismaClient()

export const maxDuration = 60
export const dynamic = "force-dynamic"

/* ────────────────────────────────────────────────────────────
 * Rate Limiter — IP당 분당 5회
 * ScrapingBee 무료 티어가 1,000 req/월 → 한 사용자가 무차별 호출하지 못하게 차단.
 * 분석 흐름상 검색→상세 두 번 호출되므로 실질 5건/분은 충분히 여유.
 * ──────────────────────────────────────────────────────────── */
const WINDOW_MS = 60 * 1000
const MAX_PER_WINDOW = 5
const hits = new Map<string, { count: number; reset: number }>()

function rateLimit(ip: string): { ok: boolean; msg?: string } {
  const now = Date.now()
  const w = hits.get(ip)
  if (!w || now > w.reset) {
    hits.set(ip, { count: 1, reset: now + WINDOW_MS })
  } else {
    w.count++
    if (w.count > MAX_PER_WINDOW) {
      return { ok: false, msg: "잠시 후 다시 시도해주세요." }
    }
  }
  return { ok: true }
}

/* 전성분 영역 시작 라벨 후보. 올리브영이 라벨을 바꾸는 경우가 있어 다중 대응. */
const INGREDIENT_LABELS = [
  "모든 성분",
  "전성분",
  "화장품법에 따라 기재해야 하는 모든 성분",
  "주요성분",
] as const

/* 전성분이 끝나는 시점을 식별하는 종료 패턴. 이 직전까지를 성분 목록으로 간주. */
const END_PATTERNS =
  /내용물의 용량|사용기한|사용방법|화장품제조|제조국|사용할 때|품질보증|기능성 화장품|소비자상담|주의사항/

/**
 * ScrapingBee로 대상 URL의 렌더링된 HTML을 받아옵니다.
 *
 * 옵션:
 *   - render_js=true: JS 실행 후 HTML 반환 (CSR 사이트 대응)
 *   - premium_proxy=true: 레지덴셜 IP 사용 (Cloudflare 회피의 핵심)
 *   - country_code=kr: 한국 IP 우선 (지역 제한 사이트 대응)
 *   - wait=2000: 추가 2초 대기 (지연 로딩 대비)
 */
async function scrapeHtml(
  targetUrl: string,
  apiKey: string,
  options?: { jsScenario?: object; premiumProxy?: boolean },
): Promise<string> {
  const params = new URLSearchParams({
    api_key: apiKey,
    url: targetUrl,
    render_js: "true",
    country_code: "kr",
    block_resources: "false",
  })
  // premium_proxy는 Cloudflare 우회에 필수지만 25크레딧/요청.
  // 검색 페이지는 보호가 약해 없이도 될 수 있음 → 호출 시 선택.
  if (options?.premiumProxy !== false) {
    params.set("premium_proxy", "true")
  }
  if (options?.jsScenario) {
    params.set("js_scenario", JSON.stringify(options.jsScenario))
  }
  const maxAttempts = 3
  let lastError = ""
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(`https://app.scrapingbee.com/api/v1/?${params}`)
    if (res.ok) return await res.text()
    lastError = `ScrapingBee error ${res.status}: ${await res.text()}`
    if (res.status < 500 || attempt === maxAttempts) break
    await new Promise((r) => setTimeout(r, 1000 * attempt))
  }
  throw new Error(lastError)
}

type ProductCard = { url: string; name: string; brand: string }

const stripTags = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()

/**
 * 검색 결과 HTML에서 "모든" 제품 카드를 추출합니다.
 *
 * 올리브영 마크업(검증된 실제 구조):
 *   <li class="... li_result"> <div class="prd_info">
 *     <a class="prd_thumb" href=".../getGoodsDetail.do?goodsNo=...">  ← 상세 URL
 *     <div class="prd_name"><a ...>
 *       <span class="tx_brand">메디힐</span>            ← 브랜드
 *       <p class="tx_name">... 제품명 ...</p>            ← 제품명 (여기에 있음!)
 *
 * (이전 버그: 이름을 prd_name 래퍼에서 찾아 첫 자식 태그에서 끊겨 브랜드만 잡히거나
 *  빈 값이 됐음 → 실제 이름은 p.tx_name. 또 첫 카드만 봐서 인기순 1위에 끌려갔음.)
 */
function extractProducts(html: string): ProductCard[] {
  const cards = html.split(/<li class="[^"]*li_result[^"]*">/i).slice(1)
  const products: ProductCard[] = []
  for (const card of cards) {
    const hrefMatch = card.match(
      /<a[^>]*class="[^"]*prd_thumb[^"]*"[^>]*href="([^"]+)"/i
    )
    if (!hrefMatch?.[1]) continue
    let url = hrefMatch[1].replace(/&amp;/g, "&")
    if (url.startsWith("/")) url = "https://www.oliveyoung.co.kr" + url
    else if (!url.startsWith("http"))
      url = "https://www.oliveyoung.co.kr/store/" + url

    const nameMatch = card.match(/class="tx_name"[^>]*>([\s\S]*?)<\/p>/i)
    const brandMatch = card.match(/class="tx_brand"[^>]*>([\s\S]*?)<\/span>/i)
    products.push({
      url,
      name: nameMatch?.[1] ? stripTags(nameMatch[1]) : "",
      brand: brandMatch?.[1] ? stripTags(brandMatch[1]) : "",
    })
  }
  return products
}

/**
 * 제품명을 비교용 토큰으로 정규화. 프로모션 노이즈([증정], 용량, 기획/단품 등)를 제거해
 * 본질 토큰만 남깁니다. (한 글자 토큰은 노이즈라 제외)
 */
function tokenizeName(s: string): string[] {
  return s
    .replace(/\[[^\]]*\]/g, " ") // [KBO ... 증정], [산뜻촉촉 선크림] 등 대괄호 프로모션
    .replace(/\d+\s*\+\s*\d+\s*(ml|g)?/gi, " ") // 50+50g, 40+40ml
    .replace(/\d+(\.\d+)?\s*(ml|g|매|개|호|팩)\b/gi, " ") // 용량
    .replace(/기획|단품|증정|세트|리필|본품|한정|랜덤/g, " ")
    .toLowerCase()
    .split(/[\s,/]+/)
    .filter((t) => t.length >= 2)
}

/**
 * 검색어와 가장 잘 맞는 제품을 고릅니다.
 *
 * 올리브영 검색은 "인기순"이라 첫 결과가 의도와 다를 수 있음
 * (예: "흔적 리페어 세럼" 검색 → 더 잘 팔리는 "수분 선 세럼"이 1위).
 * 점수 = (검색어 토큰 중 제품명에 포함된 수) − (제품명에만 있는 잉여 토큰 수 × 0.5)
 *        − (검색 순위 × 0.01, 동점 시 위쪽 우선)
 * → 검색어를 다 포함하면서 군더더기가 적은 제품이 최상위.
 *
 * 이름이 하나도 안 잡히면(마크업 변경 등) 첫 카드로 폴백해 검색 자체는 동작 유지.
 */
function pickBestProduct(
  products: ProductCard[],
  keyword: string
): ProductCard | null {
  if (products.length === 0) return null
  const named = products.filter((p) => p.name.length > 0)
  if (named.length === 0) return products[0] ?? null

  const qTokens = tokenizeName(keyword)
  let best: ProductCard = named[0]!
  let bestScore = -Infinity
  named.forEach((p, i) => {
    const nTokens = tokenizeName(`${p.brand} ${p.name}`)
    const matched = qTokens.filter((t) => nTokens.includes(t)).length
    const extra = nTokens.filter((t) => !qTokens.includes(t)).length
    const score = matched - extra * 0.5 - i * 0.01
    if (score > bestScore) {
      bestScore = score
      best = p
    }
  })
  return best
}

/**
 * 상세 페이지 HTML 본문에서 전성분 텍스트를 추출합니다.
 * 라벨 후보 중 가장 먼저 발견되는 위치 뒤부터 종료 패턴 직전까지를 자릅니다.
 */
function extractIngredients(html: string): string | null {
  // 태그 제거 후 순수 텍스트 기반으로 검색 (HTML의 노이즈 제거)
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")

  for (const label of INGREDIENT_LABELS) {
    const idx = text.indexOf(label)
    if (idx === -1) continue
    const after = text.substring(idx + label.length).trim()
    const endIdx = after.search(END_PATTERNS)
    const raw =
      endIdx > -1
        ? after.substring(0, endIdx).trim()
        : after.substring(0, 3000).trim()
    if (raw.length > 10) return raw
  }
  return null
}

export async function POST(req: NextRequest) {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
  const limit = rateLimit(ip)
  if (!limit.ok) return NextResponse.json({ error: limit.msg }, { status: 429 })

  // ScrapingBee 크레딧이 나가므로 로그인 사용자만 허용 (화면에서 막아도 API 직접 호출은 막히지 않음)
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) {
    return NextResponse.json({ error: ERROR_MESSAGES.LOGIN_REQUIRED }, { status: 401 })
  }

  const apiKey = process.env.SCRAPINGBEE_API_KEY
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          "올리브영 검색 기능을 사용하려면 SCRAPINGBEE_API_KEY 환경변수가 필요해요.",
      },
      { status: 500 }
    )
  }

  let body: { keyword: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  const { keyword } = body
  if (!keyword || keyword.trim().length < 2) {
    return NextResponse.json(
      { error: "검색어를 2글자 이상 입력해주세요." },
      { status: 400 }
    )
  }

  const normalizedKeyword = keyword.trim().toLowerCase()
  let usageId: string | null = null

  try {
    // ── 0단계: 캐시 확인 (DB에 저장된 이전 크롤링 결과 — 영구 캐시) ──
    const cached = await prisma.productCache.findFirst({
      where: {
        keyword: normalizedKeyword,
      },
      orderBy: { createdAt: "desc" },
    })

    if (cached) {
      return NextResponse.json({
        productName: cached.productName,
        brand: cached.brand,
        url: cached.url,
        ingredients: cached.ingredients,
        cached: true,
      })
    }

    // 캐시에 없을 때만 차감 — 여기서부터 ScrapingBee 크레딧이 실제로 쓰인다
    const usage = await consumeDailyUsage(userId, "search")
    if (!usage.ok) {
      const [message, status] =
        usage.reason === "limit_exceeded" ? [ERROR_MESSAGES.DAILY_USAGE_LIMIT, 429]
        : usage.reason === "busy" ? [ERROR_MESSAGES.BUSY, 429]
        : [ERROR_MESSAGES.LOGIN_REQUIRED, 401]
      return NextResponse.json({ error: message }, { status })
    }
    usageId = usage.usageId

    // ── 1단계: 검색 결과 페이지 (premium_proxy 없이 → 5크레딧 절약) ──
    const searchUrl = `https://www.oliveyoung.co.kr/store/search/getSearchMain.do?query=${encodeURIComponent(
      keyword.trim()
    )}`
    const searchHtml = await scrapeHtml(searchUrl, apiKey, { premiumProxy: false })

    // ── 2단계: 검색어와 가장 잘 맞는 제품 선택 ──
    // 올리브영은 "인기순" 정렬이라 첫 결과 ≠ 의도한 제품일 수 있어, 모든 카드에서
    // 검색어와 토큰 매칭이 가장 높은 제품을 고른다. (무조건 첫 결과 픽 → 오선택 방지)
    const products = extractProducts(searchHtml)
    const productInfo = pickBestProduct(products, keyword.trim())
    if (!productInfo) {
      return NextResponse.json(
        { error: `"${keyword}" 검색 결과가 없습니다.` },
        { status: 404 }
      )
    }

    // ── 3단계: 상세 페이지 받기 ──
    // "상품정보 제공고시" 섹션이 접혀있어 클릭해야 전성분이 DOM에 로드됨.
    // ScraperAPI의 js_instructions로 해당 섹션 클릭 + 대기.
    // ── 3단계: 상세 페이지 (premium_proxy + js_scenario로 "상품정보 제공고시" 클릭) ──
    const detailHtml = await scrapeHtml(productInfo.url, apiKey, {
      premiumProxy: true,
      jsScenario: {
        instructions: [
          { scroll_y: 3000 },
          { wait: 1000 },
          {
            evaluate:
              "document.querySelectorAll('button, a, dt, div, [class*=\"toggle\"], [class*=\"artc\"]').forEach(el => { if (el.textContent && el.textContent.includes('상품정보 제공고시')) el.click() })",
          },
          { wait: 2000 },
        ],
      },
    })

    // ── 4단계: 전성분 텍스트 추출 ──
    const ingredients = extractIngredients(detailHtml)

    if (!ingredients) {
      return NextResponse.json({
        productName: productInfo.name,
        brand: productInfo.brand,
        url: productInfo.url,
        ingredients: null,
        message: "제품은 찾았지만 전성분을 추출하지 못했어요.",
      })
    }

    // ── 5단계: 캐시 저장 (다음 검색 시 ScrapingBee 호출 불필요) ──
    prisma.productCache
      .create({
        data: {
          keyword: normalizedKeyword,
          productName: productInfo.name,
          brand: productInfo.brand,
          url: productInfo.url,
          ingredients,
        },
      })
      .catch(() => {})

    return NextResponse.json({
      productName: productInfo.name,
      brand: productInfo.brand,
      url: productInfo.url,
      ingredients,
    })
  } catch (err) {
    // ScrapingBee 요청 자체가 실패한 경우 — 결과를 못 받았으니 차감 취소
    if (usageId) await refundUsage(usageId)
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "올리브영 검색 중 오류 발생",
      },
      { status: 502 }
    )
  }
}
