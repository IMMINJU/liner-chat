'use client'

import { messages as m } from '@/lib/messages'
import type { TrackSuggestion } from '@/app/api/tracks/search/route'

/**
 * 메인 입력창 아래의 시드 곡 선택 목록. 상태(검색 중/결과/없음/실패)와 키보드 활성 항목은
 * 부모(HomeChat)가 들고, 여기선 그리기와 클릭만 맡는다.
 *
 * 디자인: 카드 배경 위 1px 라인, 제목 serif·메타 mono, 활성 항목은 좌측 mustard 라인.
 */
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
  return (
    <div
      id="seed-suggestions"
      role="listbox"
      className="absolute left-0 right-0 z-20 mt-2 rounded border border-[color:var(--border)] bg-[color:var(--card)]"
      style={{ boxShadow: '0 12px 40px rgba(0,0,0,0.55)' }}
    >
      {status === 'searching' && items.length === 0 ? (
        <div className="font-mono text-xs px-4 py-3 text-[color:var(--muted-foreground)]">{m.seedPicker.searching}</div>
      ) : null}
      {status === 'failed' ? (
        <div className="font-korean-sans text-xs px-4 py-3 text-[color:var(--muted-foreground)]">{m.seedPicker.failed}</div>
      ) : null}
      {status === 'ready' && items.length === 0 ? (
        <div className="font-korean-sans text-xs px-4 py-3 text-[color:var(--muted-foreground)]">{m.seedPicker.noMatches}</div>
      ) : null}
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
            className="w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors border-l-2"
            style={{
              borderLeftColor: active ? 'var(--accent)' : 'transparent',
              background: active ? 'rgba(244,239,230,0.04)' : 'transparent',
            }}
          >
            {t.coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={t.coverUrl}
                alt=""
                width={40}
                height={40}
                loading="lazy"
                className="shrink-0 block"
                style={{ width: 40, height: 40, objectFit: 'cover' }}
              />
            ) : (
              <div className="shrink-0" style={{ width: 40, height: 40, background: 'rgba(244,239,230,0.05)' }} />
            )}
            <div className="min-w-0 flex-1">
              <div className="font-serif truncate" style={{ fontSize: '16px' }}>
                {t.name}
              </div>
              <div className="font-mono text-xs text-[color:var(--muted-foreground)] truncate">
                {t.artist}
                {t.album ? ` · ${t.album}` : ''}
                {t.year ? ` · ${t.year}` : ''}
              </div>
            </div>
          </button>
        )
      })}
      {items.length > 0 ? (
        <div className="font-korean-sans text-[10px] px-4 py-2 border-t border-[color:var(--border)] text-[color:var(--muted-foreground)]">
          {m.seedPicker.hint}
        </div>
      ) : null}
    </div>
  )
}
