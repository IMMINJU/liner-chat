import { NextRequest, NextResponse } from 'next/server'
import { runCuration, type CurateOk, type CurateResult } from '@/lib/curator'
import { clientIpFrom, finishRequest, guardRequest, seedKeyOf } from '@/lib/guard'
import { classifyIntent } from '@/lib/intent'
import { messages as m } from '@/lib/messages'

export const dynamic = 'force-dynamic'
// Fluid Compute raises the Hobby function ceiling from 60s to 300s. We don't
// need the full 300 — a healthy curation finishes in 25-40s — but the extra
// headroom lets the curator's retry + supplement passes run to completion
// instead of being guillotined mid-flight. 120s is a generous wall that's
// still well inside the platform cap, so a genuinely stuck call still gets a
// typed error rather than a raw 504.
export const maxDuration = 300

/**
 * Race envelope around runCuration. The curator has its own hard cap, but if
 * for any reason that cap doesn't fire (e.g. an unhandled SDK retry loop),
 * this guarantees /api/chat returns *something* before the platform function
 * timeout kicks in. Kept ~10s under maxDuration to leave room for intent
 * classification + JSON serialization on either side.
 */
// 2026-08-16: 300s(Fluid 상한)로 확장 — "시간은 걸려도 매칭 품질" 결정. 큐레이터 240s + intent/직렬화 여유.
const CHAT_HARD_CAP_MS = 280_000

async function withChatCap(work: Promise<CurateResult>): Promise<CurateResult> {
  const cap = new Promise<CurateResult>((resolve) =>
    setTimeout(
      () =>
        resolve({
          ok: false,
          code: 'llm_failed',
          message: `chat exceeded ${CHAT_HARD_CAP_MS}ms (route cap)`,
        }),
      CHAT_HARD_CAP_MS
    )
  )
  return Promise.race([work, cap])
}

/**
 * message: 자유 문장(intent 분류 → 큐레이션 / small talk).
 * seedTrackId: 메인 입력창의 곡 선택 목록(/api/tracks/search)에서 고른 Spotify track id —
 *   있으면 intent 분류를 건너뛰고 그 곡을 시드로 바로 큐레이션한다(문장은 userNote 조향
 *   힌트로만 쓰인다). 시드 오추출을 UI에서 원천 제거하는 경로.
 */
type ChatRequest = { message?: string; seedTrackId?: string }

export type ChatResponse =
  | (Omit<CurateOk, 'ok'> & { kind: 'kinship_curate' })
  | { kind: 'kinship_curate_failed'; code: string; message: string }
  /** 같은 시드를 몇 분 안에 다시 부른 경우 — 새로 만들지 않고 기존 결과로 안내 (lib/guard.ts) */
  | { kind: 'kinship_curate_cached'; curationId: number }
  | { kind: 'small_talk'; notice: string }
  | { kind: 'error'; error: string }

export async function POST(req: NextRequest) {
  let body: ChatRequest
  try {
    body = (await req.json()) as ChatRequest
  } catch {
    return NextResponse.json<ChatResponse>(
      { kind: 'error', error: m.chat.error },
      { status: 400 }
    )
  }

  const text = (body.message ?? '').trim()
  const seedTrackId = (body.seedTrackId ?? '').trim()
  if (!text && !seedTrackId) {
    return NextResponse.json<ChatResponse>(
      { kind: 'error', error: m.chat.emptyInput },
      { status: 400 }
    )
  }

  // 요청 가드: IP·전역 호출 수, 24시간 지출, 같은 시드 중복 (lib/guard.ts). LLM을 부르기 전에 거절한다.
  const guard = await guardRequest({
    route: 'chat',
    ip: clientIpFrom(req.headers),
    seedKey: seedKeyOf({ trackId: seedTrackId || null, text: seedTrackId ? null : text }),
  })
  if (!guard.ok) {
    if (guard.code === 'duplicate' && guard.existingCurationId) {
      return NextResponse.json<ChatResponse>({ kind: 'kinship_curate_cached', curationId: guard.existingCurationId })
    }
    return NextResponse.json<ChatResponse>(
      { kind: 'kinship_curate_failed', code: guard.code, message: guard.code },
      { status: 429, headers: guard.retryAfterSec ? { 'Retry-After': String(guard.retryAfterSec) } : undefined }
    )
  }
  const requestId = guard.requestId

  try {
    if (seedTrackId) {
      console.log(`[chat] picked seed track_id=${seedTrackId}`)
      const result = await withChatCap(
        runCuration({
          query: text || null,
          seed: { type: 'track_id', track_id: seedTrackId },
        })
      )
      if (!result.ok) {
        await finishRequest(requestId, 'failed')
        return NextResponse.json<ChatResponse>({
          kind: 'kinship_curate_failed',
          code: result.code,
          message: result.message,
        })
      }
      await finishRequest(requestId, 'ok', result.curationId)
      const { ok: _ok, ...rest } = result
      void _ok
      return NextResponse.json<ChatResponse>({ kind: 'kinship_curate', ...rest })
    }

    const tIntent = Date.now()
    const intent = await classifyIntent(text)
    console.log(
      `[chat] classifyIntent ${Date.now() - tIntent}ms kind=${intent.kind}`
    )

    switch (intent.kind) {
      case 'kinship_curate': {
        console.log(`[chat] kinship_curate seed=${JSON.stringify(intent.seed)}`)
        const result = await withChatCap(
          runCuration({
            query: text,
            seed: intent.seed,
            depth: intent.depth,
            // 참조 곡/축(명시 지목 시에만 존재) — userNote 원문과 별개의 구조화 신호
            ...(intent.reference ? { reference: intent.reference } : {}),
            ...(intent.focus_dimension ? { focus: intent.focus_dimension } : {}),
          })
        )
        if (!result.ok) {
          await finishRequest(requestId, 'failed')
          return NextResponse.json<ChatResponse>({
            kind: 'kinship_curate_failed',
            code: result.code,
            message: result.message,
          })
        }
        await finishRequest(requestId, 'ok', result.curationId)
        const { ok: _ok, ...rest } = result
        void _ok
        return NextResponse.json<ChatResponse>({
          kind: 'kinship_curate',
          ...rest,
        })
      }
      case 'small_talk':
      default:
        await finishRequest(requestId, 'small_talk')
        return NextResponse.json<ChatResponse>({
          kind: 'small_talk',
          notice: m.chat.smallTalk,
        })
    }
  } catch (err) {
    await finishRequest(requestId, 'failed')
    return NextResponse.json<ChatResponse>(
      {
        kind: 'error',
        error:
          m.chat.error +
          ' (' +
          (err instanceof Error ? err.message : String(err)) +
          ')',
      },
      { status: 500 }
    )
  }
}
