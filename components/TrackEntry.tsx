'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { stripMarkdownEmphasis } from '@/lib/format'
import { messages as m, pipelineErrorFor } from '@/lib/messages'
import { CurationProgress } from './CurationProgress'
import { useDigging } from './DiggingProvider'
import { usePlayer } from './player/PlayerProvider'

/*
 * 트랙 항목. 카드가 아니라 지면 위의 한 단락이다 — 박스도 채움도 없고 아래
 * 헤어라인 하나로만 나뉜다. 임베드는 여기 없다(페이지에 하나, 하단 독).
 *
 * 재생 어포던스는 왼쪽 mono 인덱스 번호다. hover하면 재생 삼각형으로 바뀐다.
 * 초록 원형 버튼을 쓰지 않는 이유: 초록은 Spotify와 직접 연결되는 것에만 쓴다.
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
  parentCurationId: number
}

function dimensionLabel(d: string): string {
  return m.curation.linkDimensionLabels[d as keyof typeof m.curation.linkDimensionLabels] ?? d
}

export function TrackEntry(props: TrackEntryProps) {
  const [hovered, setHovered] = useState(false)
  const { current, isPlaying, play, toggle } = usePlayer()
  const router = useRouter()
  const { busyTrackId, begin, end } = useDigging()
  const [error, setError] = useState<string | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)

  const isCurrent = current?.id === props.id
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
    <div className="relative">
      {/* 재생 중 표시: 왼쪽 여백의 teal 마커. 초록은 쓰지 않는다. */}
      {isCurrent ? (
        <span
          aria-hidden
          className="absolute -left-6 top-1 bottom-1 w-[2px]"
          style={{ background: 'var(--teal)' }}
        />
      ) : null}

      <div
        className="grid gap-x-4 py-5"
        style={{
          // 인덱스 · 커버 · 본문. 시드 커버(최대 200px)와 위계가 뒤집히지 않게
          // 항목 커버는 72px로 묶어 둔다.
          gridTemplateColumns: '36px 72px 1fr',
          opacity: isCurrent ? 1 : 0.92,
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <button
          type="button"
          onClick={onPlay}
          aria-label={`${props.artist} — ${props.name} ${isCurrent && isPlaying ? m.player.pause : m.player.play}`}
          aria-pressed={isCurrent && isPlaying}
          className="flex items-start pt-[3px] font-mono text-[12px] tracking-[0.05em] transition-colors"
          style={{ color: hovered || isCurrent ? 'var(--foreground)' : 'var(--muted-foreground)' }}
        >
          {hovered ? (
            <svg width="14" height="14" viewBox="0 0 14 14" className="mt-[2px]" aria-hidden>
              {isCurrent && isPlaying ? (
                <>
                  <rect x="2" y="2" width="3.5" height="10" fill="currentColor" />
                  <rect x="8.5" y="2" width="3.5" height="10" fill="currentColor" />
                </>
              ) : (
                <path d="M3 2l9 5-9 5V2z" fill="currentColor" />
              )}
            </svg>
          ) : isCurrent && isPlaying ? (
            /* 재생 중에는 번호 대신 이퀄라이저가 선다. 막대마다 주기를 어긋나게
               둬서 세 개가 한 몸으로 움직이지 않게 한다. */
            <span aria-hidden className="mt-[5px] flex h-3 items-end gap-[2px]">
              {[0, 0.35, 0.7].map((delay, i) => (
                <span
                  key={i}
                  className="eq-bar block w-[2px]"
                  style={{
                    height: 12,
                    background: 'var(--mustard)',
                    animationDelay: `${delay}s`,
                    animationDuration: `${0.9 + i * 0.25}s`,
                  }}
                />
              ))}
            </span>
          ) : (
            <span style={{ opacity: isCurrent ? 1 : 0.5 }}>
              {String(props.index).padStart(2, '0')}
            </span>
          )}
        </button>

        {/* 앨범 커버 — 이것도 재생 버튼이다. 반경 0, 그림자 없음
            (그림자는 시드 커버 한 곳만). */}
        <button
          type="button"
          onClick={onPlay}
          tabIndex={-1}
          aria-hidden
          className="relative block h-[72px] w-[72px] self-start"
        >
          {/* 커버는 항상 제 색으로 둔다. 어둡게 덮거나 불투명도를 낮추지 않는다. */}
          {props.coverUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={props.coverUrl}
              alt=""
              loading="lazy"
              className="block h-full w-full object-cover"
            />
          ) : (
            <span className="block h-full w-full" style={{ background: 'var(--background-alt)' }} />
          )}
        </button>

        {/*
         * 본문 영역 전체가 재생 히트 영역이다. 인덱스 번호와 커버만 눌러야 했더니
         * 과녁이 너무 좁았다. 키보드 접근은 왼쪽 인덱스 버튼이 맡으므로 여기엔
         * role을 주지 않는다(같은 컨트롤을 두 번 읽히지 않게).
         */}
        <div onClick={onPlay} className="cursor-pointer">
          <div
            className="font-serif leading-tight"
            style={{
              fontSize: 'clamp(20px, 2vw, 26px)',
              fontWeight: isCurrent ? 600 : 400,
              color: isCurrent ? 'var(--foreground)' : 'rgba(244,239,230,0.90)',
            }}
          >
            {props.name}
          </div>

          <div className="mt-1 font-mono text-[10px] uppercase tracking-[0.12em] text-[color:var(--muted-foreground)]">
            {props.artist}
          </div>
          <div className="font-mono text-[10px]" style={{ color: 'rgba(244,239,230,0.35)' }}>
            {props.album ?? '—'}
            {props.year ? ` · ${props.year}` : ''}
          </div>

          {props.note ? (
            /* 이 문장이 제품의 본문이다. 곡 제목 다음으로 크게 둔다
               (14px → 16px, 폭 560 → 620). */
            <p
              className="font-korean-serif italic"
              style={{
                marginTop: 12,
                // 곡 설명도 같은 이유로 접는다(14 ~ 16px).
                fontSize: 'clamp(14px, 1.6vw, 16px)',
                lineHeight: 1.7,
                color: 'rgba(201,166,93,0.92)',
                maxWidth: 620,
              }}
            >
              {stripMarkdownEmphasis(props.note)}
            </p>
          ) : null}

          {/* 액션 줄은 재생 히트 영역에서 뺀다 — 링크·버튼을 누를 때 재생이
              같이 걸리지 않게 전파를 막는다. */}
          <div
            className="mt-[10px] flex flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            {props.dimensions?.map((d) => (
              <span
                key={d}
                className="font-korean-sans rounded-full border px-2.5 py-1 text-[10px]"
                style={{ borderColor: 'rgba(59,107,115,0.5)', color: 'rgba(244,239,230,0.8)' }}
              >
                {dimensionLabel(d)}
              </span>
            ))}

            <span className="min-w-[120px] flex-1" />

            {/* Open in Spotify 링크는 뺐다. 하단 독의 임베드가 그 자리에서
                Spotify로 열어 주므로 항목마다 반복할 이유가 없다. */}
            {myDigging && startedAt !== null ? (
              <CurationProgress startedAt={startedAt} compact />
            ) : (
              <button
                type="button"
                onClick={dig}
                disabled={digLocked}
                className="font-korean-sans text-xs text-[color:var(--muted-foreground)] transition-colors hover:text-[color:var(--foreground)] disabled:opacity-30"
                title={digLocked ? '다른 트랙 진행 중' : undefined}
              >
                {m.curation.actions.digDeeper}
              </button>
            )}
          </div>

          {error ? (
            <div
              className="font-korean-sans mt-2 border-l-2 px-3 py-2 text-[10px]"
              style={{ borderColor: 'var(--film-red)', background: 'rgba(161,52,42,0.08)' }}
            >
              {error}
            </div>
          ) : null}
        </div>
      </div>

      <div
        aria-hidden
        className="h-px"
        style={{ background: 'linear-gradient(to right, var(--border) 60%, transparent)' }}
      />
    </div>
  )
}
