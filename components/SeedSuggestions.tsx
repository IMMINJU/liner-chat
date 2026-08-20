'use client'

import { messages as m } from '@/lib/messages'
import type { TrackSuggestion } from '@/app/api/tracks/search/route'

/**
 * 입력 줄 아래에 붙는 시드 곡 목록. 상태(검색 중/결과/없음/실패)와 키보드 활성 항목은
 * 부모(HomeChat)가 들고, 여기선 그리기와 클릭만 맡는다.
 *
 * 디자인: 뜨는 패널이 아니라 지면 위에 그대로 이어지는 목록이다. 고른 항목만 흰 카드에
 * 잎색 3px 링이 서고 나머지는 배경 없이 놓인다. 검색 중에는 스켈레톤 두 줄을 둔다 —
 * 목록이 통째로 사라졌다 나타나면 아래 칩이 위아래로 튄다.
 */
function Skeleton() {
  return (
    <div className="flex items-center gap-4 px-3 py-3">
      <span aria-hidden className="h-13 w-13 shrink-0 rounded-[15px] bg-tint-warm" />
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <span aria-hidden className="h-3 w-2/5 rounded-full bg-tint-warm" />
        <span aria-hidden className="h-2.5 w-3/5 rounded-full bg-[color:rgba(38,49,42,0.06)]" />
      </span>
    </div>
  )
}

function Notice({ tone, children }: { tone: 'quiet' | 'alert'; children: React.ReactNode }) {
  return (
    <div className="flex max-w-[660px] items-center gap-3.5 rounded-[1.75rem] bg-card px-6 py-5">
      <span
        aria-hidden
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
        style={{ background: tone === 'alert' ? 'var(--alert)' : 'var(--tint)' }}
      >
        {tone === 'alert' ? (
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
            <path d="M10 5.5V11" stroke="#FBFAF3" strokeWidth="2.4" strokeLinecap="round" />
            <circle cx="10" cy="14.6" r="1.4" fill="#FBFAF3" />
          </svg>
        ) : (
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
            <circle cx="9" cy="9" r="5.6" stroke="#2C4A38" strokeWidth="2" />
            <path d="M13.4 13.4L17 17" stroke="#2C4A38" strokeWidth="2" strokeLinecap="round" />
          </svg>
        )}
      </span>
      <p className="font-korean text-base leading-relaxed text-ink">{children}</p>
    </div>
  )
}

export function SeedSuggestions({
  status,
  items,
  activeIndex,
  onPick,
  onHover,
}: {
  status: 'idle' | 'searching' | 'ready' | 'failed'
  items: TrackSuggestion[]
  activeIndex: number
  onPick: (t: TrackSuggestion) => void
  onHover: (i: number) => void
}) {
  if (status === 'idle') return null

  if (status === 'searching' && items.length === 0) {
    return (
      <div id="seed-suggestions" role="listbox" aria-busy className="flex max-w-[720px] flex-col gap-2">
        <Skeleton />
        <Skeleton />
        <span className="font-korean px-3 text-sm font-medium text-[color:var(--muted-foreground)]">
          {m.seedPicker.searching}
        </span>
      </div>
    )
  }

  if (status === 'failed') {
    return <Notice tone="alert">{m.seedPicker.failed}</Notice>
  }

  if (status === 'ready' && items.length === 0) {
    return <Notice tone="quiet">{m.seedPicker.noMatches}</Notice>
  }

  return (
    <div id="seed-suggestions" role="listbox" className="flex max-w-[720px] flex-col gap-2">
      {items.map((t, i) => {
        const active = i === activeIndex
        return (
          <button
            key={t.id}
            type="button"
            role="option"
            aria-selected={active}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => e.preventDefault() /* 입력 blur 전에 클릭을 받는다 */}
            onClick={() => onPick(t)}
            className="flex w-full items-center gap-4 rounded-[1.5rem] px-3 py-3 text-left transition-colors duration-200 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
            style={{
              background: active ? 'var(--card)' : 'transparent',
              boxShadow: active ? '0 0 0 3px var(--leaf)' : undefined,
            }}
          >
            {t.coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={t.coverUrl}
                alt=""
                width={52}
                height={52}
                loading="lazy"
                className="h-13 w-13 shrink-0 rounded-[15px] object-cover"
              />
            ) : (
              <span
                aria-hidden
                className="h-13 w-13 shrink-0 rounded-[15px]"
                style={{ background: active ? 'var(--tint)' : 'var(--tint-warm)' }}
              />
            )}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-display truncate text-lg font-semibold text-ink">{t.name}</span>
              <span className="font-korean truncate text-sm font-medium text-[color:var(--muted-foreground)]">
                {t.artist}
                {t.album ? ` · ${t.album}` : ''}
                {t.year ? ` · ${t.year}` : ''}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
