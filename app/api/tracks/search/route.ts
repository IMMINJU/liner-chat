import { NextRequest, NextResponse } from 'next/server'
import { spotifyFetch } from '@/lib/spotify/client'
import type { SpotifyPagedResponse } from '@/lib/spotify/types'
import type { SpotifyTrackWithPopularity } from '@/lib/spotify/catalog'
import { isNoiseCandidate, normalizeForMatch, stripVersionNoise } from '@/lib/spotify/catalog'
import { clientIpFrom, guardRequest } from '@/lib/guard'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

/**
 * GET /api/tracks/search?q=<가수 제목>
 *
 * 메인 입력창의 시드 선택 목록용. 앱 토큰(Client Credentials)으로 공개 /v1/search만
 * 호출하고(로그인 없음), 같은 곡의 리마스터/싱글 중복은 (아티스트, 꼬리 제거 제목)로
 * 접어 최대 8건을 돌려준다. 순위는 Spotify 검색 순서 그대로 — 여기서 고른 track_id는
 * /api/chat에 seedTrackId로 넘어가 intent 분류 없이 바로 큐레이션된다.
 */
export type TrackSuggestion = {
  id: string
  name: string
  artist: string
  album: string
  year: number | null
  coverUrl: string | null
}

export type TrackSearchResponse = { ok: true; items: TrackSuggestion[] } | { ok: false; error: 'search_failed' | 'rate_limited' }

const LIMIT = 8

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (q.length < 2) return NextResponse.json<TrackSearchResponse>({ ok: true, items: [] })
  // IP당 분당 한도 (Spotify 쿼터 보호, lib/guard.ts)
  const guard = await guardRequest({ route: 'search', ip: clientIpFrom(req.headers) })
  if (!guard.ok) return NextResponse.json<TrackSearchResponse>({ ok: false, error: 'rate_limited' }, { status: 429 })
  try {
    /*
     * Accept-Language를 붙이면 Spotify가 로컬라이즈된 표기를 돌려준다
     * (2026-08-16 실측: `한로로 입춘` → 헤더 없이 "Let Me Love My Youth",
     * ko-KR로 "입춘". 트랙 ID는 동일하고 market 파라미터는 영향이 없다).
     *
     * 표시용 경로에만 붙인다. lib/spotify/catalog.ts의 verifyTrack은 Sonnet이
     * 제안한 영문 제목과 정확 일치로 비교하므로, 거기에 이 헤더가 붙으면
     * 멀쩡한 곡이 조용히 드랍된다.
     */
    const resp = await spotifyFetch<{ tracks: SpotifyPagedResponse<SpotifyTrackWithPopularity> }>(
      `/v1/search?q=${encodeURIComponent(q)}&type=track&limit=16`,
      { headers: { 'Accept-Language': 'ko-KR,ko;q=0.9' } }
    )
    const items: TrackSuggestion[] = []
    const seen = new Set<string>()
    const raw = resp?.tracks.items ?? []
    // 카라오케/트리뷰트/커버 표기 잡음은 뺀다(시드 해석과 같은 규칙). 전부 잡음이면 원본 유지.
    const cleaned = raw.filter((t) => !isNoiseCandidate(t))
    for (const t of cleaned.length ? cleaned : raw) {
      const artist = t.artists[0]?.name ?? ''
      const key = `${normalizeForMatch(artist)}|${normalizeForMatch(stripVersionNoise(t.name))}`
      if (seen.has(key)) continue
      seen.add(key)
      const imgs = t.album.images ?? []
      const cover = imgs.find((i) => (i.width ?? 0) <= 300 && (i.width ?? 0) >= 64) ?? imgs[imgs.length - 1] ?? null
      const y = Number((t.album.release_date ?? '').slice(0, 4))
      items.push({
        id: t.id,
        name: t.name,
        artist,
        album: t.album.name,
        year: Number.isFinite(y) && y > 0 ? y : null,
        coverUrl: cover?.url ?? null,
      })
      if (items.length >= LIMIT) break
    }
    return NextResponse.json<TrackSearchResponse>({ ok: true, items })
  } catch (err) {
    console.log(`[tracks/search] failed: ${err instanceof Error ? err.message : String(err)}`)
    return NextResponse.json<TrackSearchResponse>({ ok: false, error: 'search_failed' }, { status: 502 })
  }
}
