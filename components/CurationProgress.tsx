'use client'

import { useEffect, useState } from 'react'
import { messages as m } from '@/lib/messages'

/** 큐레이션 요청의 최대 대기 시간(ms). Fluid Compute 함수 한도(300s)에 맞춘 UI 상한. */
export const CURATION_MAX_WAIT_MS = 300_000

/**
 * 큐레이션 대기 UI. 서버는 진행 상황을 스트리밍하지 않으므로(단일 JSON 응답) 여기 단계
 * 문구는 파이프라인의 대략적 순서·소요(dossier ~10s → Sonnet ~45s → 검증 → 판정 → 보충)를
 * 따른 **예상**이다. 진행 막대는 시간 함수(1 − e^(−t/60s), 97%에서 멈춤)라 "끝나감"을
 * 약속하지 않고, 경과 시간과 5분 상한만 정직하게 보여준다.
 *
 * 홈에서는 막대(variant='bar')를 입력창 밑줄 자리에 겹쳐 놓고 문구(variant='text')만 아래에
 * 둔다. 막대는 mustard.
 */
export function CurationProgress({
  startedAt,
  compact = false,
  variant = 'full',
}: {
  startedAt: number
  /** 디깅 버튼 옆처럼 한 줄로 쓰는 축약형 */
  compact?: boolean
  /**
   * 'full'   막대 + 문구 (기본)
   * 'bar'    막대만. 입력창 밑줄 위에 겹쳐 놓을 때 쓴다
   * 'text'   문구만. 'bar'와 짝을 이룬다
   */
  variant?: 'full' | 'bar' | 'text'
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(id)
  }, [])
  const elapsedMs = Math.max(0, now - startedAt)
  const sec = Math.floor(elapsedMs / 1000)
  const phase = [...m.progress.phases].reverse().find((p) => sec >= p.from) ?? m.progress.phases[0]
  const pct = Math.min(97, Math.round(100 * (1 - Math.exp(-elapsedMs / 60_000))))
  const long = elapsedMs > 150_000

  if (compact) {
    return (
      <span className="font-mono text-xs text-[color:var(--muted-foreground)]" aria-live="polite">
        {m.progress.digging(sec)}
      </span>
    )
  }

  // 막대만. 입력창 밑줄(1px --border) 자리에 겹쳐 놓으므로 자체 트랙은 그리지 않는다.
  if (variant === 'bar') {
    return (
      <div
        aria-hidden
        className="h-px transition-[width] duration-500 ease-linear"
        style={{ width: `${pct}%`, background: 'var(--accent)' }}
      />
    )
  }

  return (
    <div className="space-y-3" role="status" aria-live="polite">
      <div className="flex items-baseline justify-between gap-4">
        <div className="font-mono uppercase tracking-widest text-[10px] text-[color:var(--muted-foreground)]">
          {m.progress.title}
        </div>
        <div className="font-mono text-xs tabular-nums text-[color:var(--muted-foreground)]">
          {m.progress.elapsed(sec)} / {m.progress.elapsed(CURATION_MAX_WAIT_MS / 1000)}
        </div>
      </div>
      {variant === 'full' ? (
        <div className="h-px w-full" style={{ background: 'var(--border)' }} aria-hidden>
          <div
            className="h-px transition-[width] duration-500 ease-linear"
            style={{ width: `${pct}%`, background: 'var(--accent)' }}
          />
        </div>
      ) : null}
      <div className="font-korean-sans text-sm" style={{ color: 'rgba(244, 239, 230, 0.85)' }}>
        {phase.text}
        <span className="inline-block w-6 text-left" aria-hidden>
          {'.'.repeat((sec % 3) + 1)}
        </span>
      </div>
      <div className="font-korean-sans text-xs text-[color:var(--muted-foreground)]">
        {long ? m.progress.longWaitNote : m.progress.maxWaitNote}
      </div>
    </div>
  )
}
