/**
 * 사용자별 일일 AI 사용 횟수 제한
 * ────────────────────────────────────────────────────────────
 * [왜 필요한가]
 * skindit은 사용자에게 무료지만, 분석/채팅 1회마다 Claude API 비용이 발생한다.
 * 기존 IP 기반 메모리 카운터(api-utils.ts rateLimit)는 서버리스 인스턴스마다
 * 카운트가 분리되고 IP만 바꾸면 우회되므로, 비용 상한을 보장하지 못한다.
 * → DB에 사용 기록(usage_logs)을 남기고 "사용자 단위"로 하루 횟수를 제한한다.
 *
 * [동시성 — 비관적 락]
 * "오늘 사용 횟수 세기 → 한도 미만이면 기록 추가"는 조회 후 쓰기(check-then-act)라
 * 같은 사용자의 요청이 동시에 들어오면 둘 다 한도 미만으로 판단해 한도를 넘길 수 있다.
 *
 * 낙관적 락(version 컬럼)은 "기존 행 수정"의 충돌만 감지할 수 있는데, 여기서는
 * 기존 행을 수정하지 않고 새 행을 INSERT하므로 version으로 막을 수 없다.
 * 조건부 UPDATE(WHERE count < limit)도 "개수"를 저장한 행이 없어 쓸 수 없다.
 *
 * 그래서 트랜잭션 안에서 해당 사용자의 users 행을 SELECT ... FOR UPDATE로 잠근다.
 * 같은 사용자의 요청은 이 행에서 줄을 서서 하나씩 "세기 → 기록"을 수행하고,
 * 다른 사용자끼리는 서로 다른 행을 잠그므로 막지 않는다.
 * 락은 COUNT + INSERT 동안만(수 ms) 유지되고, Claude API 호출 전에 풀린다.
 */
import { prisma } from "@/lib/prisma"

/** 하루 최대 사용 횟수 (한국 시간 자정에 초기화) */
export const DAILY_LIMITS = {
  analysis: 30, // /api/analyze — 성분 분석, 다이어리 팁 등
  chat: 50, // /api/chat/ai — AI 피부 상담
  ocr: 20, // /api/ocr — 전성분 사진 인식 (Claude Vision)
  search: 10, // /api/oliveyoung — 올리브영 검색. 캐시에 없어 ScrapingBee를 부를 때만 차감
} as const

export type UsageType = keyof typeof DAILY_LIMITS

const KST_OFFSET_MS = 9 * 60 * 60 * 1000

/** 한국 시간 기준 오늘 00:00을 UTC Date로 반환 (서버가 UTC인 Vercel에서도 KST 자정 기준) */
export function startOfTodayKST(now: Date = new Date()): Date {
  const kst = new Date(now.getTime() + KST_OFFSET_MS)
  return new Date(
    Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS,
  )
}

export type ConsumeResult =
  | { ok: true; usageId: string; remaining: number }
  | { ok: false; reason: "limit_exceeded" | "user_not_found" | "busy" }

/**
 * 락 대기 상한. 같은 사용자의 요청이 한꺼번에 몰려(연타·병렬 호출) 줄이 길어지면
 * 끝없이 기다리지 않고 "busy"로 끊어 "잠시 후 다시" 안내한다. (Prisma P2028)
 * - maxWait: 커넥션 풀에서 트랜잭션을 시작하기까지 기다리는 최대 시간
 * - timeout: 트랜잭션(락 대기 포함) 전체 최대 시간
 */
const TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const

function isTransactionTimeout(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2028"
}

/**
 * 오늘 사용 가능 횟수가 남아 있으면 1회를 기록(차감)하고 usageId를 반환한다.
 * AI 호출이 실패하면 refundUsage(usageId)로 되돌려야 한다.
 */
export async function consumeDailyUsage(
  userId: string,
  type: UsageType,
): Promise<ConsumeResult> {
  const limit = DAILY_LIMITS[type]

  try {
    return await consumeInTransaction(userId, type, limit)
  } catch (err) {
    if (isTransactionTimeout(err)) {
      // 데이터는 롤백되어 안전함. 500 대신 "잠시 후 다시"로 응답하도록 busy 반환
      return { ok: false, reason: "busy" }
    }
    throw err
  }
}

async function consumeInTransaction(
  userId: string,
  type: UsageType,
  limit: number,
): Promise<ConsumeResult> {
  return prisma.$transaction(async (tx) => {
    // 🔒 비관적 락: 같은 사용자의 동시 요청은 여기서 대기했다가 순서대로 진행
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE id = ${userId} FOR UPDATE
    `
    if (locked.length === 0) {
      return { ok: false as const, reason: "user_not_found" as const }
    }

    const usedToday = await tx.usageLog.count({
      where: { userId, type, createdAt: { gte: startOfTodayKST() } },
    })
    if (usedToday >= limit) {
      return { ok: false as const, reason: "limit_exceeded" as const }
    }

    const log = await tx.usageLog.create({ data: { userId, type } })
    return { ok: true as const, usageId: log.id, remaining: limit - usedToday - 1 }
  }, TX_OPTIONS)
  // 트랜잭션 종료(커밋) 시점에 락 해제
}

/** AI 호출 실패 시 차감한 1회를 되돌린다. 실패해도 사용자 응답은 막지 않는다. */
export async function refundUsage(usageId: string): Promise<void> {
  try {
    await prisma.usageLog.delete({ where: { id: usageId } })
  } catch (err) {
    console.warn("[usage-limit] refund failed:", usageId, err instanceof Error ? err.message : err)
  }
}
