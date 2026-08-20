'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { ChatResponse } from '@/app/api/chat/route'
import type { TrackSearchResponse, TrackSuggestion } from '@/app/api/tracks/search/route'
import { cleanLlmText } from '@/lib/format'
import { messages as m, pipelineErrorFor } from '@/lib/messages'
import { CURATION_MAX_WAIT_MS, CurationProgress } from './CurationProgress'
import { SeedSuggestions } from './SeedSuggestions'

// Category render order for the recommendation thumbnails in the summary card.
// kinship last because it's "the crossing" payoff. Matches the detail page.
const CATEGORY_ORDER = ['influence', 'peer', 'descendant', 'kinship'] as const

/** 카테고리별 색. 상세 페이지의 번호 원·괘선과 같은 순서다. */
const CATEGORY_COLOR: Record<(typeof CATEGORY_ORDER)[number], string> = {
  influence: 'var(--leaf)',
  peer: 'var(--sky)',
  descendant: 'var(--lime)',
  kinship: 'var(--lemon)',
}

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
    <section className="flex flex-col gap-10">
      <h1
        className="font-korean max-w-[1000px] font-black text-ink"
        style={{ fontSize: 'clamp(38px, 6.6vw, 96px)', lineHeight: 1.04, letterSpacing: '-0.03em' }}
      >
        {m.chat.headingLines.map((line, i) => (
          <span key={line} className="block">
            {line}
            {i === 0 ? <span className="sr-only"> </span> : null}
          </span>
        ))}
      </h1>

      <form onSubmit={onSubmit} className="flex flex-col gap-10">
        {/*
         * 입력은 상자가 아니라 큰 글자 한 줄이다. 밑줄은 4px 잎색이고, 큐레이션이
         * 도는 동안 그 밑줄 자체가 진행 막대가 된다(막대를 따로 그리지 않는다).
         */}
        <div className="flex max-w-[1120px] flex-col gap-4">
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
              placeholder={m.seedPicker.placeholder}
              role="combobox"
              aria-expanded={suggestStatus !== 'idle'}
              aria-controls="seed-suggestions"
              aria-autocomplete="list"
              aria-label={m.seedPicker.placeholder}
              autoComplete="off"
              disabled={busy}
              className="font-display w-full bg-transparent pb-4 font-extrabold text-ink caret-lemon outline-none placeholder:text-[color:rgba(38,49,42,0.38)] disabled:text-[color:rgba(38,49,42,0.55)]"
              style={{ fontSize: 'clamp(28px, 4.2vw, 56px)', lineHeight: 1.1, letterSpacing: '-0.025em' }}
            />
            {/* 밑줄. 유휴 상태에서는 옅은 잎색, 포커스·입력 중에는 진한 잎색,
                큐레이션 중에는 왼쪽부터 차오르는 진행 막대. */}
            <div
              aria-hidden
              className="absolute inset-x-0 bottom-0 h-1 rounded-full"
              style={{ background: busy ? 'rgba(63,122,78,0.22)' : query ? 'var(--leaf)' : 'rgba(63,122,78,0.3)' }}
            />
            {busy && startedAt !== null ? (
              <div className="absolute inset-x-0 bottom-0">
                <CurationProgress startedAt={startedAt} variant="bar" />
              </div>
            ) : null}
          </div>

          {!busy ? (
            <div className="font-korean flex flex-wrap items-center gap-4 text-[15px] font-medium text-[color:var(--muted-foreground)]">
              <span>{m.seedPicker.enterHint}</span>
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[color:rgba(38,49,42,0.3)]" />
              <span>{m.seedPicker.arrowHint}</span>
              {picked ? (
                <>
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[color:rgba(38,49,42,0.3)]" />
                  <span className="text-ink">{m.seedPicker.picked(picked.artist, picked.name)}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setPicked(null)
                      inputRef.current?.focus()
                    }}
                    className="rounded-full bg-tint px-3.5 py-1.5 text-[13px] font-semibold text-leaf-deep transition-colors hover:bg-lime focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
                  >
                    {m.seedPicker.clearPicked}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        {listOpen ? (
          <SeedSuggestions
            status={suggestStatus}
            items={suggestions}
            activeIndex={activeIndex}
            onPick={pick}
            onHover={setActiveIndex}
          />
        ) : null}

        {busy && startedAt !== null ? <CurationProgress startedAt={startedAt} /> : null}

        {!busy ? (
          <div className="flex flex-wrap gap-3">
            {m.seedChips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                onClick={() => {
                  setQuery(chip.query)
                  void send(chip.query)
                }}
                className="font-korean h-13 rounded-full bg-tint px-7 text-base font-semibold text-ink transition-colors duration-200 hover:bg-lime focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
              >
                {chip.label}
              </button>
            ))}
          </div>
        ) : null}
      </form>

      {error ? (
        <div className="flex max-w-[720px] flex-col gap-3.5 rounded-[2rem] bg-card p-8">
          <div className="flex items-center gap-3">
            <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-alert">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path d="M10 5.5V11" stroke="#FBFAF3" strokeWidth="2.4" strokeLinecap="round" />
                <circle cx="10" cy="14.6" r="1.4" fill="#FBFAF3" />
              </svg>
            </span>
            <span className="font-display text-xl font-semibold text-ink">{m.pipeline.unknown.title}</span>
          </div>
          <p className="font-korean text-base leading-relaxed text-[color:var(--muted-foreground)]">{error}</p>
        </div>
      ) : null}

      {response ? (
        <div className="flex flex-col gap-6">
          {response.kind === 'kinship_curate' ? (
            <div className="flex max-w-[900px] flex-col gap-7 rounded-[2.5rem] bg-card p-9">
              <blockquote className="font-korean text-2xl font-medium leading-relaxed text-ink">
                {cleanLlmText(response.lineage_notes)}
              </blockquote>

              <div className="flex flex-col gap-5">
                {CATEGORY_ORDER.map((cat) => {
                  const items = response.categories[cat]
                  if (!items || items.length === 0) return null
                  return (
                    <div key={cat} className="flex flex-col gap-2.5">
                      <div className="flex items-center gap-3">
                        <span
                          aria-hidden
                          className="h-3 w-3 shrink-0 rounded-full"
                          style={{ background: CATEGORY_COLOR[cat] }}
                        />
                        <span className="font-korean text-sm font-semibold text-ink">
                          {m.curation.categories[cat]}
                        </span>
                      </div>
                      <div className="flex flex-col gap-2 pl-6">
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
                                className="h-11 w-11 shrink-0 rounded-xl object-cover"
                              />
                            ) : (
                              <span aria-hidden className="h-11 w-11 shrink-0 rounded-xl bg-tint" />
                            )}
                            <span className="flex min-w-0 flex-col gap-0.5">
                              <span className="font-display truncate text-[17px] text-ink">{t.name}</span>
                              <span className="font-korean truncate text-[13px] font-medium text-[color:var(--muted-foreground)]">
                                {t.artist}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>

              <Link
                href={`/curations/${response.curationId}`}
                className="font-korean inline-flex h-13 w-fit items-center rounded-full bg-leaf-deep px-7 text-base font-bold text-ink-inverse transition-colors duration-200 hover:bg-leaf-hover focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
              >
                {m.curation.actions.openResult}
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
                const actionLabel = (copy as { actionLabel?: string }).actionLabel
                return (
                  <div className="flex max-w-[720px] flex-col gap-3.5 rounded-[2rem] bg-card p-8">
                    <div className="flex items-center gap-3">
                      <span
                        aria-hidden
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-alert"
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                          <path d="M10 5.5V11" stroke="#FBFAF3" strokeWidth="2.4" strokeLinecap="round" />
                          <circle cx="10" cy="14.6" r="1.4" fill="#FBFAF3" />
                        </svg>
                      </span>
                      <span className="font-display text-xl font-semibold text-ink">{copy.title}</span>
                    </div>
                    <p className="font-korean text-base leading-relaxed text-[color:var(--muted-foreground)]">
                      {copy.body}
                    </p>
                    {actionHref && actionLabel ? (
                      <Link
                        href={actionHref}
                        className="font-korean w-fit rounded-full bg-tint px-5 py-2.5 text-sm font-semibold text-leaf-deep transition-colors hover:bg-lime focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
                      >
                        {actionLabel}
                      </Link>
                    ) : null}
                    {altBody ? (
                      <p className="font-korean text-sm text-[color:var(--muted-foreground)]">{altBody}</p>
                    ) : null}
                  </div>
                )
              })()
            : null}

          {response.kind === 'kinship_curate_cached' ? (
            <div className="flex max-w-[720px] flex-col gap-3.5 rounded-[2rem] bg-card p-8">
              <div className="flex items-center gap-3">
                <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-lime">
                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                    <path
                      d="M5 10.5L8.4 14L15 7"
                      stroke="#26312A"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="font-display text-xl font-semibold text-ink">{m.pipeline.duplicateSeed.title}</span>
              </div>
              <p className="font-korean text-base leading-relaxed text-[color:var(--muted-foreground)]">
                {m.pipeline.duplicateSeed.body}
              </p>
              <Link
                href={`/curations/${response.curationId}`}
                className="font-korean inline-flex h-12 w-fit items-center rounded-full bg-leaf-deep px-6 text-[15px] font-bold text-ink-inverse transition-colors duration-200 hover:bg-leaf-hover focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
              >
                {m.pipeline.duplicateSeed.action}
              </Link>
            </div>
          ) : null}

          {response.kind === 'small_talk' ? (
            <p className="font-korean max-w-[720px] rounded-[2rem] bg-card p-8 text-base leading-relaxed text-ink">
              {response.notice}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
