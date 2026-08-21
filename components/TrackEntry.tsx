'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { cleanLlmText } from '@/lib/format'
import { messages as m, pipelineErrorFor } from '@/lib/messages'
import { CurationProgress } from './CurationProgress'
import { useDigging } from './DiggingProvider'
import { usePlayer } from './player/PlayerProvider'

/*
 * 트랙 항목. 지면 위에 뜬 흰 카드다. 카테고리마다 달라지는 건 커버 자리의 옅은
 * 색 하나뿐이고 나머지는 어느 섹션에서나 같다 — 그래서 이 컴포넌트를 카테고리별로
 * 분기하지 않는다.
 *
 * 재생 어포던스는 커버다. 카드 본문 아무 데나 눌러도 재생되고, 칩과 버튼만 전파를
 * 막는다. 키보드 접근은 커버 버튼이 맡는다 — 오른쪽에 원을 하나 더 두면 카드 전체가
 * 이미 히트 영역이라 그 원이 장식으로만 남는다.
 */

export type TrackEntryProps = {
  id: string
  index: number
  total: number
  name: string
  artist: string
  album: string | null
  year: number | null
  coverUrl: string | null
  spotifyUrl: string | null
  note?: string
  dimensions?: string[]
  section: string
  /** 커버 자리의 옅은 색. 카테고리를 따라간다. */
  coverTint: string
  parentCurationId: number
}

function dimensionLabel(d: string): string {
  return m.curation.linkDimensionLabels[d as keyof typeof m.curation.linkDimensionLabels] ?? d
}

export function TrackEntry(props: TrackEntryProps) {
  const { current, isPlaying, status, play, toggle } = usePlayer()
  const router = useRouter()
  const { busyTrackId, begin, end } = useDigging()
  const [error, setError] = useState<string | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)

  const [hovered, setHovered] = useState(false)
  const isCurrent = current?.id === props.id
  const playing = isCurrent && isPlaying
  const loading = isCurrent && status === 'loading'
  /** 원이 가운데로 커지는 상태 — hover / 재생 중 / 준비 중 */
  const active = hovered || playing || loading
  const myDigging = busyTrackId === props.id
  const digLocked = busyTrackId !== null && !myDigging

  function onPlay() {
    if (isCurrent) {
      toggle()
      return
    }
    play({
      id: props.id,
      name: props.name,
      artist: props.artist,
      spotifyUrl: props.spotifyUrl,
      section: props.section,
      index: props.index,
      total: props.total,
    })
  }

  async function dig() {
    setError(null)
    setStartedAt(Date.now())
    begin(props.id)
    try {
      const res = await fetch('/api/curate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seed: { type: 'track_id', track_id: props.id },
          parent_curation_id: props.parentCurationId,
        }),
      })
      const data = (await res.json()) as
        | { ok: true; curationId: number }
        | { ok: false; code: string; message: string; curationId?: number }
      if (data.ok === false) {
        // 같은 곡을 몇 분 안에 다시 판 경우(lib/guard.ts duplicate) — 기존 결과로 이동
        if (data.code === 'duplicate' && data.curationId) {
          router.push(`/curations/${data.curationId}`)
          end()
          return
        }
        // 서버 message에는 내부 진단문이 섞일 수 있어 code → 사용자 향 문구로 통일.
        const copy = pipelineErrorFor(data.code)
        setError(`${copy.title} — ${copy.body}`)
        end()
        return
      }
      router.push(`/curations/${data.curationId}`)
    } catch (e) {
      console.error('[dig] request failed', e)
      setError(`${m.pipeline.unknown.title} — ${m.pipeline.unknown.body}`)
      end()
    }
  }

  return (
    <div
      className="flex flex-col gap-4 rounded-[2rem] bg-card p-6 transition-transform duration-200 sm:flex-row sm:items-start sm:gap-5 sm:p-6 sm:hover:-translate-y-0.5"
      style={{
        boxShadow: playing ? '0 0 0 3px var(--lime)' : undefined,
        opacity: digLocked ? 0.55 : 1,
      }}
    >
      {/* 번호 자리. 재생 중에는 이퀄라이저가 선다. 태블릿 아래에서는 숨긴다 —
          순서는 이미 위에서 아래로 읽힌다. */}
      <span className="hidden w-6 shrink-0 pt-7 lg:block">
        {playing ? (
          <span aria-hidden className="flex h-4 items-end gap-[3px]">
            {[0, 0.35, 0.7].map((delay, i) => (
              <span
                key={i}
                className="eq-bar block w-[3px] rounded-full bg-leaf"
                style={{ height: 14, animationDelay: `${delay}s`, animationDuration: `${0.9 + i * 0.25}s` }}
              />
            ))}
          </span>
        ) : (
          <span className="tnum text-[15px] text-[color:var(--muted-foreground)]">
            {String(props.index).padStart(2, '0')}
          </span>
        )}
      </span>

      {/*
       * 커버가 재생 버튼이다. 카드 오른쪽에 원을 하나 더 두면 카드 전체가 이미
       * 재생 히트 영역이라 그 원이 장식으로만 남는다 — 그래서 뺐다.
       *
       * 다만 원을 hover에만 띄우면 터치 기기에서는 재생 가능한지가 아예 안 보인다.
       * 그래서 유휴에도 작은 원(32px, 반투명 크림)을 커버 오른쪽 아래에 두고,
       * hover·포커스·재생 중에만 가운데로 커지며 색이 찬다.
       */}
      <button
        type="button"
        onClick={onPlay}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        aria-label={`${props.artist} — ${props.name} ${playing ? m.player.pause : m.player.play}`}
        aria-pressed={playing}
        className="group relative block h-22 w-22 shrink-0 overflow-hidden rounded-[22px] focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
        style={{ background: props.coverTint }}
      >
        {props.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={props.coverUrl} alt="" loading="lazy" className="block h-full w-full object-cover" />
        ) : null}

        {/* 유휴 스크림. hover·재생 중에만 깔린다 — 커버는 평소 제 색이어야 한다. */}
        <span
          aria-hidden
          className="absolute inset-0 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
          style={{ background: 'rgba(38,49,42,0.4)', opacity: active ? 1 : undefined }}
        />

        <span
          aria-hidden
          className="absolute flex items-center justify-center gap-[3px] rounded-full transition-all duration-200"
          style={
            active
              ? {
                  width: 44,
                  height: 44,
                  left: '50%',
                  top: '50%',
                  transform: 'translate(-50%, -50%)',
                  background: playing ? 'var(--leaf)' : 'var(--lemon)',
                }
              : {
                  width: 32,
                  height: 32,
                  right: 6,
                  bottom: 6,
                  background: 'rgba(251,250,243,0.92)',
                }
          }
        >
          {loading ? (
            <span className="tnum text-sm text-ink">…</span>
          ) : playing ? (
            <>
              <span className="h-3.5 w-1 rounded-full bg-lemon" />
              <span className="h-3.5 w-1 rounded-full bg-lemon" />
            </>
          ) : (
            <svg
              width={active ? 16 : 12}
              height={active ? 16 : 12}
              viewBox="0 0 18 18"
              fill="none"
              className="translate-x-[1px]"
            >
              <path d="M6 4L14 9L6 14V4Z" fill="var(--ink)" />
            </svg>
          )}
        </span>
      </button>

      {/* 본문 전체가 재생 히트 영역이다. 키보드는 커버 버튼이 맡으므로 여기엔
          role을 주지 않는다(같은 컨트롤을 두 번 읽히지 않게). */}
      <div onClick={onPlay} className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1.5">
        <span className="font-display text-[26px] font-extrabold leading-tight text-ink">{props.name}</span>
        <span className="font-display text-base font-semibold text-[color:rgba(38,49,42,0.72)]">{props.artist}</span>
        <span className="font-korean text-sm font-medium text-[color:var(--muted-foreground)]">
          {props.album ?? '—'}
          {props.year ? ` · ${props.year}` : ''}
        </span>

        {props.note ? (
          /*
           * 이 문장이 제품의 본문이다 — "이 곡이 왜 여기 있는지".
           * 제목·아티스트·앨범 아래 평문으로 두면 메타데이터의 연장처럼 읽혀서 그냥
           * 지나친다. 옅은 초록 면에 얹고 굵기를 500으로 올려 인용처럼 세운다.
           */
          <p className="font-korean mt-3 max-w-[660px] rounded-[1.25rem] bg-tint px-5 py-4 text-[17px] font-medium leading-[1.75] text-leaf-deep">
            {cleanLlmText(props.note)}
          </p>
        ) : null}

        {/* 액션 줄은 재생 히트 영역에서 뺀다 — 칩·버튼을 누를 때 재생이 같이
            걸리지 않게 전파를 막는다. */}
        <div className="mt-3.5 flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {props.dimensions?.map((d) => (
            <span
              key={d}
              className="font-korean rounded-full bg-tint px-4 py-2 text-sm font-medium text-leaf-deep"
            >
              {dimensionLabel(d)}
            </span>
          ))}

          <span className="min-w-[24px] flex-1" />

          {/* Open in Spotify 링크는 뺐다. 하단 독의 임베드가 그 자리에서
              Spotify로 열어 주므로 항목마다 반복할 이유가 없다. */}
          {myDigging && startedAt !== null ? (
            <CurationProgress startedAt={startedAt} compact />
          ) : (
            <button
              type="button"
              onClick={dig}
              disabled={digLocked}
              className="font-korean h-12 rounded-full bg-leaf-deep px-6.5 text-base font-bold text-ink-inverse transition-colors duration-200 hover:bg-leaf-hover focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf disabled:cursor-not-allowed disabled:bg-disabled disabled:text-[color:rgba(38,49,42,0.5)]"
              title={digLocked ? m.curation.actions.digLocked : undefined}
            >
              {m.curation.actions.digDeeper}
            </button>
          )}
        </div>

        {error ? (
          <p className="font-korean mt-2 rounded-2xl bg-[color:rgba(196,86,47,0.1)] px-4 py-3 text-sm text-ink">
            {error}
          </p>
        ) : null}
      </div>

    </div>
  )
}
