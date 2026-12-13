/**
 * 일일 사용 제한(lib/usage-limit.ts) 동시성 테스트 — 실제 PostgreSQL 대상
 * ────────────────────────────────────────────────────────────
 * 같은 사용자가 동시에 100건을 보냈을 때
 *   - 락이 없으면: "세기 → 기록" 사이에 끼어들어 한도(30)를 훨씬 넘김
 *   - 비관적 락(SELECT ... FOR UPDATE)이면: 정확히 30건만 성공
 * 을 비교해서 보여준다.
 *
 * 실행 (로컬 DB 전용 — 운영 DB 보호를 위해 localhost가 아니면 실행 거부)
 *   docker compose up -d db
 *   pnpm --filter web exec prisma migrate deploy
 *   pnpm --filter web test:concurrency
 *
 * 테스트용 사용자(@concurrency.test)는 끝나면 삭제된다.
 */
import { prisma } from "@/lib/prisma"
import { consumeDailyUsage, refundUsage, startOfTodayKST, DAILY_LIMITS } from "@/lib/usage-limit"

const TEST_EMAIL_DOMAIN = "@concurrency.test"
let failed = 0

function check(name: string, cond: boolean, detail: string) {
  console.log(`${cond ? "✅ PASS" : "❌ FAIL"}  ${name} — ${detail}`)
  if (!cond) failed++
}

function assertLocalDatabase() {
  const url = process.env.DATABASE_URL ?? ""
  const host = url.match(/@([^/:?]+)/)?.[1] ?? ""
  if (!["localhost", "127.0.0.1", "db"].includes(host)) {
    console.error(`❌ 로컬 DB에서만 실행할 수 있어요. (현재 호스트: ${host || "없음"})`)
    console.error("   docker compose up -d db 후 DATABASE_URL을 localhost로 지정하세요.")
    process.exit(1)
  }
}

async function makeUser(id: string) {
  await prisma.user.create({ data: { id, email: `${id}${TEST_EMAIL_DOMAIN}` } })
}

/** 비교용: 락 없이 같은 로직 ("세기 → 기록") */
async function consumeWithoutLock(userId: string, limit: number) {
  const used = await prisma.usageLog.count({
    where: { userId, type: "analysis", createdAt: { gte: startOfTodayKST() } },
  })
  if (used >= limit) return false
  await prisma.usageLog.create({ data: { userId, type: "analysis" } })
  return true
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { email: { endsWith: TEST_EMAIL_DOMAIN } } })
}

async function main() {
  assertLocalDatabase()
  await cleanup()

  const N = 100
  const LIMIT = DAILY_LIMITS.analysis

  // 1) 락 없는 버전 — 동시 요청 시 한도 초과가 실제로 일어나는지
  await makeUser("ct_nolock")
  const nolock = await Promise.all(Array.from({ length: N }, () => consumeWithoutLock("ct_nolock", LIMIT)))
  const nolockRows = await prisma.usageLog.count({ where: { userId: "ct_nolock" } })
  console.log(`[비교] 락 없음: 동시 ${N}건 → 성공 ${nolock.filter(Boolean).length}건, DB 기록 ${nolockRows}건 (한도 ${LIMIT})`)

  // 2) 비관적 락 버전 — 정확히 한도만큼만 성공해야 함
  await makeUser("ct_lock")
  const settled = await Promise.allSettled(Array.from({ length: N }, () => consumeDailyUsage("ct_lock", "analysis")))
  const ok = settled.filter((s) => s.status === "fulfilled" && s.value.ok).length
  const limited = settled.filter((s) => s.status === "fulfilled" && !s.value.ok && s.value.reason === "limit_exceeded").length
  const errors = settled.filter((s) => s.status === "rejected").length
  const lockRows = await prisma.usageLog.count({ where: { userId: "ct_lock" } })
  check("비관적 락: 정확히 한도만큼만 성공", ok === LIMIT && lockRows === LIMIT && errors === 0,
    `동시 ${N}건 → 성공 ${ok}, 한도초과 거절 ${limited}, 에러 ${errors}, DB 기록 ${lockRows}건`)

  // 3) 순서대로 처리됐다면 남은 횟수(remaining)가 29..0 이 한 번씩만 나와야 함
  const remainings = settled.flatMap((s) => (s.status === "fulfilled" && s.value.ok ? [s.value.remaining] : []))
  check("순서대로 처리 (remaining 중복 없음)", new Set(remainings).size === remainings.length, `${remainings.length}개 모두 다름`)

  // 4) 환불: 한도가 찬 상태에서 1건 환불하면 다시 1건만 가능
  const one = await prisma.usageLog.findFirst({ where: { userId: "ct_lock" } })
  await refundUsage(one!.id)
  const again = await consumeDailyUsage("ct_lock", "analysis")
  const after = await consumeDailyUsage("ct_lock", "analysis")
  check("환불 후 1회 재사용 가능", again.ok && !after.ok, `환불 후 ${again.ok ? "성공" : "실패"}, 그다음 ${after.ok ? "성공" : "거절"}`)

  // 5) 타입 분리: 분석 한도가 차도 채팅은 사용 가능
  const chat = await consumeDailyUsage("ct_lock", "chat")
  check("타입별 한도 분리", chat.ok, `분석 한도 초과 상태에서 채팅 ${chat.ok ? "성공" : "실패"}`)

  // 6) 다른 사용자끼리는 서로 막지 않음
  const users = Array.from({ length: 10 }, (_, i) => `ct_multi_${i}`)
  for (const u of users) await makeUser(u)
  const multi = await Promise.allSettled(users.flatMap((u) => Array.from({ length: 10 }, () => consumeDailyUsage(u, "chat"))))
  const multiOk = multi.filter((s) => s.status === "fulfilled" && s.value.ok).length
  check("여러 사용자 동시 사용", multiOk === 100, `10명 × 10건 = 성공 ${multiOk}/100`)

  // 7) KST 자정 기준 초기화
  const s1 = startOfTodayKST(new Date("2026-12-13T14:59:59Z")) // KST 23:59:59
  const s2 = startOfTodayKST(new Date("2026-12-13T15:00:00Z")) // KST 다음날 00:00
  check("KST 자정 기준", s1.toISOString() === "2026-12-12T15:00:00.000Z" && s2.toISOString() === "2026-12-13T15:00:00.000Z",
    `${s1.toISOString()} / ${s2.toISOString()}`)
}

main()
  .catch((e) => {
    console.error(e)
    failed++
  })
  .finally(async () => {
    await cleanup().catch(() => {})
    await prisma.$disconnect()
    console.log(failed ? `\n${failed}개 실패` : "\n모든 테스트 통과")
    process.exit(failed ? 1 : 0)
  })
