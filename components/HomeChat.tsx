'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { ChatResponse } from '@/app/api/chat/route'
import type { TrackSearchResponse, TrackSuggestion } from '@/app/api/tracks/search/route'
import { stripMarkdownEmphasis } from '@/lib/format'
import { messages as m, pipelineErrorFor } from '@/lib/messages'
import { CURATION_MAX_WAIT_MS, CurationProgress } from './CurationProgress'
import { SeedSuggestions } from './SeedSuggestions'

// Category render order for the recommendation thumbnails in the summary card.
// kinship last because it's "the crossing" payoff. Matches the detail page.
const CATEGORY_ORDER = ['influence', 'peer', 'descendant', 'kinship'] as const

// 예시 칩은 lib/messages.ts(seedChips)에 있다. 규약대로 사용자 향 문자열은
// 컴포넌트에 인라인하지 않는다.

// 입력 후 검색까지의 디바운스. Spotify 검색은 앱 토큰 공개 API라 비용은 없지만 429를
// 피하려고 타이핑 중엔 부르지 않는다.
const SUGGEST_DEBOUNCE_MS = 280
const SUGGEST_MIN_CHARS = 2

export function HomeChat() {
  const [query, setQuery] = useState('')
  const [response, setResponse] = useState<ChatResponse | null>(null)
  const [busy, setBusy] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // ---- 시드 곡 선택 목록 ("가수 제목" → /api/tracks/search) ----
  const [suggestStatus, setSuggestStatus] = useState<'idle' | 'searching' | 'ready' | 'failed'>('idle')
  const [suggestions, setSuggestions] = useState<TrackSuggestion[]>([])
  const [activeIndex, setActiveIndex] = useState(-1)
  const [picked, setPicked] = useState<TrackSuggestion | null>(null)
  const [focused, setFocused] = useState(false)
  const suggestSeq = useRef(0)
  // 선택된 시드가 있거나 요청 중이거나 입력이 짧으면 목록은 닫힌 상태(파생값 — effect 안에서
  // setState로 닫지 않는다).
  const listOpen = !picked && !busy && query.trim().length >= SUGGEST_MIN_CHARS

  useEffect(() => {
    if (!listOpen) return
    const seq = ++suggestSeq.current
    const ac = new AbortController()
    const timer = setTimeout(async () => {
      setSuggestStatus('searching')
      try {
        const res = await fetch(`/api/tracks/search?q=${encodeURIComponent(query.trim())}`, { signal: ac.signal })
        const data = (await res.json()) as TrackSearchResponse
        if (seq !== suggestSeq.current) return
        if (!data.ok) {
          setSuggestStatus('failed')
          setSuggestions([])
          return
        }
        setSuggestions(data.items)
        setActiveIndex(data.items.length ? 0 : -1)
        setSuggestStatus('ready')
      } catch (e) {
        if ((e as { name?: string })?.name === 'AbortError') return
        if (seq !== suggestSeq.current) return
        setSuggestStatus('failed')
        setSuggestions([])
      }
    }, SUGGEST_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [query, listOpen])

  async function send(text: string, seedTrackId?: string) {
    if ((!text.trim() && !seedTrackId) || busy) return
    setBusy(true)
    setStartedAt(Date.now())
    setError(null)
    setResponse(null)
    setSuggestStatus('idle')
    // 5분 상한: 서버(라우트 캡)가 먼저 답하지만, 네트워크가 매달리면 여기서라도 끊는다.
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), CURATION_MAX_WAIT_MS + 5_000)
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(seedTrackId ? { message: text, seedTrackId } : { message: text }),
        signal: ac.signal,
      })
      const data = (await res.json()) as ChatResponse
      if (data.kind === 'error') {
        setError(data.error)
      } else {
        setResponse(data)
      }
    } catch (e) {
      const aborted = (e as { name?: string })?.name === 'AbortError'
      setError(aborted ? `${m.pipeline.timedOut.title} ${m.pipeline.timedOut.body}` : m.chat.error)
    } finally {
      clearTimeout(timer)
      setBusy(false)
      setStartedAt(null)
    }
  }

  function pick(t: TrackSuggestion) {
    setPicked(t)
    setQuery(`${t.artist} ${t.name}`)
    setSuggestStatus('idle')
    setSuggestions([])
    // 목록에서 고른 곡은 intent 분류 없이 track_id로 바로 큐레이션한다.
    void send(`${t.artist} ${t.name}`, t.id)
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (listOpen && suggestStatus === 'ready' && activeIndex >= 0 && suggestions[activeIndex]) {
      pick(suggestions[activeIndex])
      return
    }
    void send(query, picked?.id)
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (!listOpen || suggestStatus !== 'ready' || suggestions.length === 0) {
      if (e.key === 'Escape') setSuggestStatus('idle')
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => (i + 1) % suggestions.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => (i - 1 + suggestions.length) % suggestions.length)
    } else if (e.key === 'Escape') {
      setSuggestStatus('idle')
      setActiveIndex(-1)
    }
  }

  return (
    <>
      <h1
        className="mb-8 font-display"
        style={{ fontSize: 'clamp(48px, 6vw, 72px)', lineHeight: '1.1' }}
      >
        Where do we dig today?
      </h1>

      <form onSubmit={onSubmit} className="space-y-6">
        <div className="relative">
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              // 글자를 고치면 선택은 풀린다(선택 곡과 입력이 어긋난 채로 보내지 않게).
              if (picked) setPicked(null)
            }}
            onKeyDown={onKeyDown}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={m.seedPicker.placeholder}
            role="combobox"
            aria-expanded={suggestStatus !== 'idle'}
            aria-controls="seed-suggestions"
            aria-autocomplete="list"
            autoComplete="off"
            // 포커스 밑줄은 mustard. 초록은 임베드 안에만 존재한다.
            className="font-mono italic w-full bg-transparent border-b border-[color:var(--border)] pb-3 text-base text-[color:var(--foreground)] placeholder:text-[color:var(--muted-foreground)] focus:outline-none focus:border-[color:var(--mustard)] transition-colors"
            disabled={busy}
          />
          {/* 큐레이션 중에는 진행 막대가 입력창 밑줄 위에 겹쳐 자란다.
              별도 막대를 아래에 또 그리지 않는다. */}
          {busy && startedAt !== null ? (
            <div className="absolute inset-x-0 bottom-0">
              <CurationProgress startedAt={startedAt} variant="bar" />
            </div>
          ) : null}
          {listOpen && (focused || suggestStatus === 'searching') ? (
            <SeedSuggestions
              status={suggestStatus}
              items={suggestions}
              activeIndex={activeIndex}
              onPick={pick}
              onHover={setActiveIndex}
            />
          ) : null}
        </div>

        {picked && !busy ? (
          <div className="flex items-center gap-3 font-mono text-xs text-[color:var(--muted-foreground)]">
            <span>{m.seedPicker.picked(picked.artist, picked.name)}</span>
            <button
              type="button"
              onClick={() => {
                setPicked(null)
                inputRef.current?.focus()
              }}
              className="underline-offset-2 hover:underline"
            >
              {m.seedPicker.clearPicked}
            </button>
          </div>
        ) : null}

        {busy && startedAt !== null ? (
          <CurationProgress startedAt={startedAt} variant="text" />
        ) : null}

        <div className="flex gap-3 flex-wrap">
          {m.seedChips.map((chip) => (
            <button
              key={chip.label}
              type="button"
              onClick={() => {
                setQuery(chip.query)
                void send(chip.query)
              }}
              disabled={busy}
              className="font-korean-sans px-4 py-2 rounded-full border border-[color:var(--border)] text-xs hover:border-[color:var(--foreground)] transition-colors disabled:opacity-50"
            >
              {chip.label}
            </button>
          ))}
        </div>
      </form>

      {error ? (
        <div
          className="font-korean-sans mt-8 border-l-2 px-4 py-3 text-sm"
          style={{
            borderColor: 'var(--film-red)',
            backgroundColor: 'rgba(161, 52, 42, 0.1)',
            color: 'var(--foreground)',
          }}
        >
          {error}
        </div>
      ) : null}

      {response ? (
        <div className="pt-8 space-y-8">
          {response.kind === 'kinship_curate' ? (
            <div className="bg-[color:var(--card)] p-8 rounded border border-[color:var(--border)]">
              <blockquote
                className="font-korean-serif italic leading-relaxed mb-6"
                style={{
                  fontSize: '24px',
                  lineHeight: '1.55',
                  color: 'rgba(244, 239, 230, 0.9)',
                }}
              >
                {stripMarkdownEmphasis(response.lineage_notes)}
              </blockquote>

              <div className="space-y-6 mb-8">
                {CATEGORY_ORDER.map((cat) => {
                  const items = response.categories[cat]
                  if (!items || items.length === 0) return null
                  return (
                    <div key={cat} className="space-y-2">
                      <div className="font-mono uppercase tracking-widest text-[10px] text-[color:var(--muted-foreground)]">
                        {m.curation.categories[cat]}
                      </div>
                      <div className="space-y-2">
                        {items.map((t) => (
                          <div key={t.id} className="flex items-center gap-3">
                            {t.coverUrl ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={t.coverUrl}
                                alt=""
                                width={44}
                                height={44}
                                loading="lazy"
                                className="shrink-0 block"
                                style={{
                                  width: 44,
                                  height: 44,
                                  objectFit: 'cover',
                                }}
                              />
                            ) : (
                              <div
                                className="shrink-0"
                                style={{
                                  width: 44,
                                  height: 44,
                                  background: 'rgba(244,239,230,0.05)',
                                }}
                              />
                            )}
                            <div className="flex items-baseline gap-3 min-w-0">
                              <span
                                className="font-serif truncate"
                                style={{ fontSize: '16px' }}
                              >
                                {t.name}
                              </span>
                              <span className="font-mono text-xs text-[color:var(--muted-foreground)] truncate">
                                {t.artist}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>

              <Link
                href={`/curations/${response.curationId}`}
                className="font-mono text-sm hover:text-[color:var(--accent)] transition-colors"
              >
                → 결과 보기
              </Link>
            </div>
          ) : null}

          {response.kind === 'kinship_curate_failed'
            ? (() => {
                const copy = pipelineErrorFor(response.code)
                // `altBody`/`actionHref` exist only on richer entries (e.g.
                // syncRequired). Cast in a narrowing way so TypeScript stays
                // happy without forcing every entry to share the same shape.
                const altBody = (copy as { altBody?: string }).altBody
                const actionHref = (copy as { actionHref?: string }).actionHref
                const actionLabel = (copy as { actionLabel?: string })
                  .actionLabel
                return (
                  <div
                    className="border-l-2 px-5 py-4 space-y-3"
                    style={{
                      borderColor: 'var(--film-red)',
                      backgroundColor: 'rgba(161, 52, 42, 0.08)',
                    }}
                  >
                    <div
                      className="font-korean-sans text-sm"
                      style={{ color: 'var(--foreground)' }}
                    >
                      {copy.title}
                    </div>
                    <p className="font-korean-sans text-sm leading-relaxed text-[color:var(--muted-foreground)]">
                      {copy.body}
                    </p>
                    {actionHref && actionLabel ? (
                      <Link
                        href={actionHref}
                        className="font-mono text-xs underline-offset-2 hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        → {actionLabel}
                      </Link>
                    ) : null}
                    {altBody ? (
                      <p className="font-korean-sans text-xs text-[color:var(--muted-foreground)] pt-1">
                        {altBody}
                      </p>
                    ) : null}
                  </div>
                )
              })()
            : null}

          {response.kind === 'kinship_curate_cached' ? (
            <div
              className="border-l-2 px-5 py-4 space-y-3"
              style={{ borderColor: 'var(--accent)', backgroundColor: 'rgba(201, 166, 93, 0.06)' }}
            >
              <div className="font-korean-sans text-sm" style={{ color: 'var(--foreground)' }}>
                {m.pipeline.duplicateSeed.title}
              </div>
              <p className="font-korean-sans text-sm leading-relaxed text-[color:var(--muted-foreground)]">
                {m.pipeline.duplicateSeed.body}
              </p>
              <Link
                href={`/curations/${response.curationId}`}
                className="font-mono text-xs underline-offset-2 hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                → {m.pipeline.duplicateSeed.action}
              </Link>
            </div>
          ) : null}

          {response.kind === 'small_talk' ? (
            <div className="font-korean-sans text-sm text-[color:var(--muted-foreground)]">
              {response.notice}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
