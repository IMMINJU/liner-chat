'use client'

import { useState, type ReactNode } from 'react'
import { messages as m } from '@/lib/messages'
import { usePlayer } from './player/PlayerProvider'

/*
 * 시드 히어로. 잎색 패널 하나가 페이지 위쪽을 차지하고 그 안에 커버와 제목이 든다.
 * 커버 자체가 재생 컨트롤이다.
 * - 유휴: 커버 위에 레몬색 원과 재생 삼각형
 * - hover: 원이 커진다
 * - 재생 중: 원 안이 일시정지 두 막대로 바뀐다
 * 진행선은 두지 않는다 — 하단 독의 임베드 안에 이미 Spotify 진행 바가 있다.
 */
export function SeedCoverPlay({
  trackId,
  name,
  artist,
  spotifyUrl,
  coverUrl,
  alt,
  children,
}: {
  trackId: string
  name: string
  artist: string
  spotifyUrl: string | null
  coverUrl: string | null
  alt: string
  /** 커버 오른쪽 제목 블록 */
  children?: ReactNode
}) {
  const [hovered, setHovered] = useState(false)
  const { current, isPlaying, status, play, toggle } = usePlayer()
  const isCurrent = current?.id === trackId
  const playing = isCurrent && isPlaying
  const loading = isCurrent && status === 'loading'

  function onClick() {
    if (!trackId) return
    if (isCurrent) {
      toggle()
      return
    }
    play({ id: trackId, name, artist, spotifyUrl, section: m.curation.seedLabel })
  }

  return (
    <section className="flex flex-col gap-8 rounded-[3rem] bg-leaf p-8 sm:p-10 lg:flex-row lg:items-center lg:gap-12 lg:p-12">
      <button
        type="button"
        onClick={onClick}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        aria-label={playing ? m.player.pause : m.player.play}
        aria-pressed={playing}
        className="relative block shrink-0 overflow-hidden rounded-[2.25rem] bg-leaf-deep focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-lemon"
        style={{ width: 'clamp(148px, 22vw, 248px)', aspectRatio: '1' }}
      >
        {coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={coverUrl} alt={alt} loading="eager" className="block h-full w-full object-cover" />
        ) : null}

        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center transition-colors duration-200"
          style={{ background: coverUrl ? 'rgba(38,49,42,0.35)' : 'transparent' }}
        >
          <span
            className="flex items-center justify-center gap-1 rounded-full bg-lemon transition-transform duration-200"
            style={{
              width: 'clamp(56px, 8vw, 80px)',
              height: 'clamp(56px, 8vw, 80px)',
              transform: hovered ? 'scale(1.08)' : 'scale(1)',
            }}
          >
            {loading ? (
              <span className="tnum text-lg text-ink">…</span>
            ) : playing ? (
              <>
                <span className="h-6 w-1.5 rounded-full bg-ink" />
                <span className="h-6 w-1.5 rounded-full bg-ink" />
              </>
            ) : (
              <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                <path d="M9 6.5L19 13L9 19.5V6.5Z" fill="var(--ink)" />
              </svg>
            )}
          </span>
        </span>
      </button>

      <div className="flex min-w-0 flex-col gap-3">{children}</div>
    </section>
  )
}
