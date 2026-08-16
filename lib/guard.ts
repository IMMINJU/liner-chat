import { createHash } from 'node:crypto'
import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { apiRequests, curations } from '@/db/schema'

/*
 * 요청 가드 (2026-08-16) — 과도한 호출로 인한 트래픽·토큰 소모 방지.
 *
 * 왜: 로그인이 없어 URL만 알면 누구나 /api/chat·/api/curate를 부를 수 있고, 큐레이션 1건이
 * Sonnet 2~3콜 + 웹검색 3회 ≈ $0.13·70초다. 앱 안의 잠금(DiggingProvider, busy 버튼)은 한
 * 브라우저 안에서만 통한다. 서버에서 IP별·전역 호출 수와 24시간 추정 지출을 DB(api_requests +
 * curations.pipeline_stats.usage)로 세어 넘으면 LLM을 부르기 전에 거절한다.
 *
 * 한도(전부 env로 조정, 기본값은 1인 사용 + 약간의 여유):
 *   LIMIT_IP_CURATIONS_PER_10MIN=4   같은 IP가 10분에 큐레이션 4건
 *   LIMIT_IP_CURATIONS_PER_DAY=25    같은 IP가 24시간에 25건
 *   LIMIT_GLOBAL_CURATIONS_PER_HOUR=20  전체 1시간 20건
 *   LIMIT_GLOBAL_CURATIONS_PER_DAY=60   전체 24시간 60건
 *   LIMIT_DAILY_BUDGET_USD=8         24시간 추정 지출(성공분 estUsd 합 + 실패 건 × $0.05)
 *   LIMIT_DUP_SEED_MINUTES=10        같은 시드(track_id 또는 문장)를 10분 안에 다시 부르면 기존 결과로 안내
 *   LIMIT_IP_SEARCH_PER_MIN=30       곡 선택 목록 검색(Spotify) IP당 분당
 *   GUARD_DISABLED=1                 전부 끔(로컬 개발·벤치)
 *
 * 경계: 카운트는 요청 시작 시 기록(진행 중도 셈에 든다 → 동시 요청 폭주도 잡힌다). DB 조회 1~2회
 * (~50~100ms) 추가. IP는 x-forwarded-for 첫 값, sha256(salt+ip)로만 저장.
 * Anthropic 콘솔의 월 지출 한도·Vercel 방화벽은 별개의 마지막 방어선이라 같이 켜둘 것.
 */

export type GuardRoute = 'chat' | 'curate' | 'search'
export type GuardRejectCode = 'rate_limited' | 'budget_exhausted' | 'duplicate'
export type GuardResult =
  | { ok: true; requestId: number }
  | { ok: false; code: GuardRejectCode; retryAfterSec?: number; existingCurationId?: number }

const num = (k: string, d: number) => {
  const v = Number(process.env[k])
  return Number.isFinite(v) && v >= 0 ? v : d
}
export const isGuardDisabled = () => process.env.GUARD_DISABLED === '1'

export function clientIpFrom(headers: Headers): string | null {
  const xff = headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0]?.trim() || null
  return headers.get('x-real-ip') || headers.get('cf-connecting-ip') || null
}

export function hashIp(ip: string | null): string {
  const salt = process.env.GUARD_SALT ?? 'liner-chat'
  return createHash('sha256').update(`${salt}:${ip ?? 'unknown'}`).digest('hex').slice(0, 24)
}

/** 시드 중복 억제 키: track_id면 그대로, 문장이면 소문자·공백 정규화 */
export function seedKeyOf(input: { trackId?: string | null; text?: string | null }): string | null {
  if (input.trackId) return `id:${input.trackId}`
  const t = (input.text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  return t ? `q:${t.slice(0, 120)}` : null
}

const FAILED_ATTEMPT_EST_USD = 0.05

/**
 * 한도를 확인하고 통과하면 요청 행을 기록한다(outcome=null). 거절이면 rejected 행을 남긴다.
 * 절대 throw하지 않는다 — DB가 죽어 있으면 통과시킨다(가드가 서비스를 멈추면 안 된다).
 */
export async function guardRequest(args: {
  route: GuardRoute
  ip: string | null
  seedKey?: string | null
}): Promise<GuardResult> {
  if (isGuardDisabled()) return { ok: true, requestId: 0 }
  const ipHash = hashIp(args.ip)
  const now = Date.now()
  const since = (ms: number) => new Date(now - ms)
  try {
    if (args.route === 'search') {
      const perMin = num('LIMIT_IP_SEARCH_PER_MIN', 30)
      const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(apiRequests)
        .where(and(eq(apiRequests.route, 'search'), eq(apiRequests.ipHash, ipHash), gte(apiRequests.createdAt, since(60_000))))
      if ((row?.n ?? 0) >= perMin) return { ok: false, code: 'rate_limited', retryAfterSec: 60 }
      const [ins] = await db.insert(apiRequests).values({ route: 'search', ipHash, outcome: 'ok' }).returning({ id: apiRequests.id })
      return { ok: true, requestId: ins?.id ?? 0 }
    }

    // 큐레이션 라우트(chat/curate) — 거절된 시도는 셈에서 뺀다.
    const curationRoutes = sql`${apiRequests.route} in ('chat','curate')`
    const notRejected = sql`(${apiRequests.outcome} is null or ${apiRequests.outcome} <> 'rejected')`
    const count = async (where: ReturnType<typeof and>) => {
      const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(apiRequests).where(where)
      return row?.n ?? 0
    }
    const ip10 = await count(and(curationRoutes, notRejected, eq(apiRequests.ipHash, ipHash), gte(apiRequests.createdAt, since(10 * 60_000))))
    if (ip10 >= num('LIMIT_IP_CURATIONS_PER_10MIN', 4)) return reject('rate_limited', 10 * 60)
    const ipDay = await count(and(curationRoutes, notRejected, eq(apiRequests.ipHash, ipHash), gte(apiRequests.createdAt, since(24 * 3600_000))))
    if (ipDay >= num('LIMIT_IP_CURATIONS_PER_DAY', 25)) return reject('rate_limited', 3600)
    const gHour = await count(and(curationRoutes, notRejected, gte(apiRequests.createdAt, since(3600_000))))
    if (gHour >= num('LIMIT_GLOBAL_CURATIONS_PER_HOUR', 20)) return reject('rate_limited', 1800)
    const gDay = await count(and(curationRoutes, notRejected, gte(apiRequests.createdAt, since(24 * 3600_000))))
    if (gDay >= num('LIMIT_GLOBAL_CURATIONS_PER_DAY', 60)) return reject('rate_limited', 3600)

    // 24시간 추정 지출: 성공 큐레이션의 estUsd 합 + 실패 시도 × 0.05
    const budget = num('LIMIT_DAILY_BUDGET_USD', 8)
    if (budget > 0) {
      const [spent] = await db
        .select({ usd: sql<number>`coalesce(sum((${curations.pipelineStats}->'usage'->>'estUsd')::numeric), 0)::float` })
        .from(curations)
        // 캘리브레이션·벤치 실행([calibration] 마커)은 앱 트래픽이 아니라 지출 한도에서 뺀다
        .where(and(gte(curations.createdAt, since(24 * 3600_000)), sql`(${curations.query} is null or ${curations.query} not like '[calibration]%')`))
      const failed = await count(and(curationRoutes, eq(apiRequests.outcome, 'failed'), gte(apiRequests.createdAt, since(24 * 3600_000))))
      const est = (spent?.usd ?? 0) + failed * FAILED_ATTEMPT_EST_USD
      if (est >= budget) {
        console.log(`[guard] daily budget reached: est $${est.toFixed(2)} ≥ $${budget}`)
        return reject('budget_exhausted', 3600)
      }
    }

    // 같은 시드 중복 억제: 최근 N분 안에 같은 seedKey로 성공한 큐레이션이 있으면 그걸 안내한다.
    const dupMin = num('LIMIT_DUP_SEED_MINUTES', 10)
    if (args.seedKey && dupMin > 0) {
      const [dup] = await db
        .select({ curationId: apiRequests.curationId })
        .from(apiRequests)
        .where(and(eq(apiRequests.seedKey, args.seedKey), isNotNull(apiRequests.curationId), gte(apiRequests.createdAt, since(dupMin * 60_000))))
        .orderBy(desc(apiRequests.createdAt))
        .limit(1)
      if (dup?.curationId) {
        await db.insert(apiRequests).values({ route: args.route, ipHash, seedKey: args.seedKey, outcome: 'rejected' })
        return { ok: false, code: 'duplicate', existingCurationId: dup.curationId }
      }
    }

    const [ins] = await db
      .insert(apiRequests)
      .values({ route: args.route, ipHash, seedKey: args.seedKey ?? null })
      .returning({ id: apiRequests.id })
    return { ok: true, requestId: ins?.id ?? 0 }
  } catch (err) {
    console.log(`[guard] check failed (allowing): ${err instanceof Error ? err.message : String(err)}`)
    return { ok: true, requestId: 0 }
  }

  async function reject(code: GuardRejectCode, retryAfterSec: number): Promise<GuardResult> {
    try {
      await db.insert(apiRequests).values({ route: args.route, ipHash, seedKey: args.seedKey ?? null, outcome: 'rejected' })
    } catch {
      // 기록 실패는 무시
    }
    console.log(`[guard] rejected ${args.route} ip=${ipHash.slice(0, 8)} code=${code}`)
    return { ok: false, code, retryAfterSec }
  }
}

/** 요청 종료 기록. 절대 throw하지 않는다. */
export async function finishRequest(requestId: number, outcome: 'ok' | 'failed' | 'small_talk', curationId?: number): Promise<void> {
  if (!requestId) return
  try {
    await db
      .update(apiRequests)
      .set({ outcome, ...(curationId ? { curationId } : {}) })
      .where(eq(apiRequests.id, requestId))
  } catch (err) {
    console.log(`[guard] finish failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}
