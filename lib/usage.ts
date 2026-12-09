/*
 * LLM 사용량 원장(ledger) — 큐레이션 1건이 쓴 토큰·검색 횟수를 단계별로 모아
 * pipeline_stats.usage로 남기고, 공시 단가로 비용을 추정한다.
 *
 * 왜 (2026-08-16): "유료 호출(웹검색 dossier·판정 콜)을 켜면 1건에 얼마나 더 드나"를
 * 로그의 출력 토큰만으로 추정하다 보니 입력·캐시 토큰이 빠졌다. 응답의 usage를 그대로
 * 남기면 추정이 아니라 실측이 된다. 큐레이션 밖의 intent 콜(app/api/chat)은 여기 안 든다.
 *
 * 단가는 2026-08 Anthropic 공시가(USD / 1M 토큰, 웹검색은 1k회당). 바뀌면 여기만 고친다 —
 * estUsd는 어디까지나 추정치이고 청구서가 진실이다.
 */
import type Anthropic from '@anthropic-ai/sdk'

export type LlmUsage = {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** 서버측 web_search 호출 수(dossier만) */
  searches?: number
  model: string
}

export type UsageStage = 'kinship_first' | 'kinship_retry' | 'kinship_supplement' | 'judge' | 'dossier'

export type UsageLedgerEntries = Partial<Record<UsageStage, LlmUsage>>

export type UsageLedger = {
  entries: UsageLedgerEntries
  add: (stage: UsageStage, u: LlmUsage) => void
}

export function createUsageLedger(): UsageLedger {
  const entries: UsageLedgerEntries = {}
  return {
    entries,
    add(stage, u) {
      const prev = entries[stage]
      entries[stage] = prev
        ? {
            model: u.model,
            input: prev.input + u.input,
            cacheRead: prev.cacheRead + u.cacheRead,
            cacheWrite: prev.cacheWrite + u.cacheWrite,
            output: prev.output + u.output,
            ...(prev.searches !== undefined || u.searches !== undefined
              ? { searches: (prev.searches ?? 0) + (u.searches ?? 0) }
              : {}),
          }
        : u
    },
  }
}

/** Anthropic 응답의 usage 블록 → LlmUsage (없는 필드는 0) */
export function usageOf(resp: Anthropic.Message, model: string): LlmUsage {
  const u = resp.usage
  const searches = u?.server_tool_use?.web_search_requests
  return {
    model,
    input: u?.input_tokens ?? 0,
    cacheRead: u?.cache_read_input_tokens ?? 0,
    cacheWrite: u?.cache_creation_input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    ...(searches ? { searches } : {}),
  }
}

/** USD per 1M tokens (2026-08-16 공시가, platform.claude.com/docs/en/about-claude/pricing). 모델 id 접두로
 * 매칭 — 먼저 맞는 항목이 이기므로 구체적인 접두를 위에 둔다. 4.7 이후 모델은 새 토크나이저라 같은 글에서
 * 토큰이 ~30% 많이 나오지만 여기 단가는 그대로 곱하면 된다(usage가 이미 그 토크나이저 기준). */
const PRICES: { prefix: string; input: number; output: number; cacheWrite: number; cacheRead: number }[] = [
  { prefix: 'claude-fable-5', input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 },
  { prefix: 'claude-opus-5', input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { prefix: 'claude-opus-4-8', input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { prefix: 'claude-opus-4-7', input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { prefix: 'claude-opus-4-6', input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { prefix: 'claude-opus-4-5', input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  { prefix: 'claude-opus-4', input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  { prefix: 'claude-sonnet-5', input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  { prefix: 'claude-sonnet-4', input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  // Haiku 5.5: 프롬프트 ≤100K 단가(초과 시 $0.50/$2.50 — 이 앱의 콜은 모두 100K 미만).
  { prefix: 'claude-haiku-5', input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  { prefix: 'claude-haiku-4', input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
]
const WEB_SEARCH_USD_PER_1K = 10

export function estimateUsd(u: LlmUsage): number {
  const p = PRICES.find((x) => u.model.startsWith(x.prefix))
  if (!p) return 0
  const tok = (u.input * p.input + u.output * p.output + u.cacheWrite * p.cacheWrite + u.cacheRead * p.cacheRead) / 1_000_000
  const search = ((u.searches ?? 0) * WEB_SEARCH_USD_PER_1K) / 1000
  return tok + search
}

export function estimateLedgerUsd(entries: UsageLedgerEntries): number {
  let s = 0
  for (const u of Object.values(entries)) if (u) s += estimateUsd(u)
  return Math.round(s * 10000) / 10000
}
