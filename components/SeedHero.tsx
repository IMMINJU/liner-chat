'use client'

import { useState, type ReactNode } from 'react'
import { messages as m } from '@/lib/messages'
import { usePlayer } from './player/PlayerProvider'

/*
 * 시드 히어로의 앨범 커버. 커버 자체가 재생 컨트롤이다.
 * - 유휴: 커버만
 * - hover: 어두운 스크림 + 흰 링 + 재생 삼각형
 * - 재생 중: 링과 아이콘이 mustard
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
    <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
      <div className="shrink-0">
        <button
          type="button"
          onClick={onClick}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          aria-label={isCurrent && isPlaying ? m.player.pause : m.player.play}
          aria-pressed={isCurrent && isPlaying}
          className="relative block"
          style={{ width: 'clamp(140px, 18vw, 200px)', aspectRatio: '1', boxShadow: '0 8px 32px rgba(0,0,0,0.6)' }}
        >
          {coverUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={coverUrl} alt={alt} loading="eager" className="block h-full w-full object-cover" />
          ) : (
            <span className="block h-full w-full" style={{ background: 'var(--background-alt)' }} />
          )}

          <span
            aria-hidden
            className="absolute inset-0 flex items-center justify-center transition-opacity duration-200"
            style={{
              background: 'rgba(0,0,0,0.55)',
              opacity: hovered || isCurrent ? 1 : 0,
            }}
          >
            <span
              className="flex h-14 w-14 items-center justify-center rounded-full transition-colors"
              style={{
                border: `2px solid ${isCurrent && isPlaying ? 'var(--mustard)' : 'var(--foreground)'}`,
              }}
            >
              {loading ? (
                <span className="font-mono text-sm">…</span>
              ) : isCurrent && isPlaying ? (
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
                  <rect x="3" y="3" width="3" height="10" fill="var(--mustard)" />
                  <rect x="10" y="3" width="3" height="10" fill="var(--mustard)" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
                  <path d="M5 3l9 5-9 5V3z" fill="var(--foreground)" />
                </svg>
              )}
            </span>
          </span>
        </button>

        {/*
         * 커버 아래 진행선은 뺐다. 재생은 전부 하단 독의 임베드가 맡고, 그 안에
         * 이미 Spotify의 진행 바가 있다. 같은 정보를 두 군데 그리지 않는다.
         * 커버는 재생 시작·정지와 상태 표시(초록 링)만 담당한다.
         */}
      </div>

      <div className="min-w-0">{children}</div>
    </div>
  )
}
