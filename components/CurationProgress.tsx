'use client'

import { useEffect, useState } from 'react'
import { messages as m } from '@/lib/messages'

/** 큐레이션 요청의 최대 대기 시간(ms). Fluid Compute 함수 한도(300s)에 맞춘 UI 상한. */
export const CURATION_MAX_WAIT_MS = 300_000

/**
 * 큐레이션 대기 UI. 서버는 진행 상황을 스트리밍하지 않으므로(단일 JSON 응답) 여기 단계
 * 문구는 파이프라인의 대략적 순서·소요(dossier ~10s → Sonnet ~45s → 검증 → 판정 → 보충)를
 * 따른 **예상**이다. 그래서 완료 체크를 찍지 않는다 — 지난 단계는 옅게, 지금 단계만
 * 진하게 둔다. 진행 막대도 시간 함수(1 − e^(−t/60s), 97%에서 멈춤)라 "끝나감"을
 * 약속하지 않고, 경과 시간과 5분 상한만 정직하게 보여준다.
 *
 * 홈에서는 막대(variant='bar')를 입력 줄 밑줄 자리에 겹쳐 놓고, 전체 카드는 그 아래에 둔다.
 */
export function CurationProgress({
  startedAt,
  compact = false,
  variant = 'full',
}: {
  startedAt: number
  /** 디깅 버튼 자리처럼 한 줄로 쓰는 축약형 */
  compact?: boolean
  /**
   * 'full'   카드 전체 (기본)
   * 'bar'    막대만. 입력 줄 밑줄 위에 겹쳐 놓을 때 쓴다
   */
  variant?: 'full' | 'bar'
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(id)
  }, [])
  const elapsedMs = Math.max(0, now - startedAt)
  const sec = Math.floor(elapsedMs / 1000)
  const phaseIndex = Math.max(
    0,
    m.progress.phases.reduce((acc, p, i) => (sec >= p.from ? i : acc), 0)
  )
  const pct = Math.min(97, Math.round(100 * (1 - Math.exp(-elapsedMs / 60_000))))
  const long = elapsedMs > 150_000

  if (compact) {
    return (
      <span
        className="font-korean inline-flex h-12 items-center gap-2.5 rounded-full bg-tint px-6 text-[15px] font-bold text-leaf-deep"
        aria-live="polite"
      >
        <span aria-hidden className="h-2 w-2 rounded-full bg-leaf" />
        {m.progress.digging(sec)}
      </span>
    )
  }

  // 막대만. 입력 줄 밑줄(4px) 자리에 겹쳐 놓으므로 자체 트랙은 그리지 않는다.
  if (variant === 'bar') {
    return (
      <div
        aria-hidden
        className="h-1 rounded-full bg-leaf transition-[width] duration-500 ease-linear"
        style={{ width: `${pct}%` }}
      />
    )
  }

  return (
    <div className="flex max-w-[820px] flex-col gap-7 rounded-[2.25rem] bg-card p-9" role="status" aria-live="polite">
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-display text-[13px] font-semibold uppercase tracking-[0.16em] text-leaf">
          {m.progress.title}
        </span>
        <span className="tnum text-base text-[color:var(--muted-foreground)]">
          {m.progress.elapsed(sec)} / {m.progress.elapsed(CURATION_MAX_WAIT_MS / 1000)}
        </span>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-tint" aria-hidden>
        <div
          className="h-1.5 rounded-full bg-leaf transition-[width] duration-500 ease-linear"
          style={{ width: `${pct}%` }}
        />
      </div>

      <ol className="flex flex-col gap-2.5">
        {m.progress.phases.map((p, i) => {
          const current = i === phaseIndex
          const passed = i < phaseIndex
          return (
            <li key={p.from} className="flex items-center gap-3.5">
              <span
                aria-hidden
                className="flex h-5.5 w-5.5 shrink-0 items-center justify-center rounded-full"
                style={{ background: passed || current ? 'var(--tint)' : 'transparent' }}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{
                    background: current ? 'var(--leaf)' : passed ? 'rgba(63,122,78,0.4)' : 'rgba(38,49,42,0.16)',
                  }}
                />
              </span>
              <span
                className="font-korean text-[17px]"
                style={{
                  fontWeight: current ? 600 : 400,
                  color: current ? 'var(--ink)' : 'var(--muted-foreground)',
                  opacity: passed || current ? 1 : 0.55,
                }}
              >
                {p.text}
              </span>
            </li>
          )
        })}
      </ol>

      <p className="font-korean text-[15px] leading-relaxed text-[color:var(--muted-foreground)]">
        {long ? m.progress.longWaitNote : m.progress.maxWaitNote}
      </p>
    </div>
  )
}
