import Anthropic from '@anthropic-ai/sdk'
import { env } from './env'

let cached: Anthropic | null = null

/*
 * Anthropic's SDK defaults to a 10-minute timeout AND retries 2x on 5xx /
 * overloaded by default. The 10-minute default is far longer than any
 * function cap, and the 2x retry can stack two slow calls back-to-back, so we
 * still override both — but with Fluid Compute the function ceiling is now
 * 300s (was 60s on plain Hobby), so the per-request timeout no longer has to
 * be aggressively tight.
 *   - timeout: 90s per request. This is just the SDK-level backstop; the
 *     kinship path (lib/kinship.ts) wraps each call in its own, tighter
 *     AbortController, and intent (Haiku) is always fast. 90s only matters as
 *     the ceiling that keeps a wedged socket from hanging toward the platform
 *     cap.
 *   - maxRetries: 0 (one slow call is bad; two stacked is what used to bust
 *     the budget — keep retries off and let the curator decide on retries).
 */
// 2026-08-16: 90s → 120s — kinship 1차 콜 캡이 90s로 올라 SDK 백스톱은 그보다 커야 한다.
const REQUEST_TIMEOUT_MS = 120_000

export function anthropic(): Anthropic {
  if (!cached) {
    cached = new Anthropic({
      apiKey: env.anthropicApiKey(),
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: 0,
    })
  }
  return cached
}

// 2026-12-09: SDK 1.x(API 2026-10-21)는 모든 모델에서 temperature/top_p/top_k를 거부한다(400) —
// 모델별로 보낼지 고르던 supportsTemperature()는 제거. 출력 일관성은 strict tool 스키마와 프롬프트가 맡는다.

export const MODELS = {
  // 2026-12-09: Haiku 4.5 → 5.5(단가 $1/$5 → $0.10/$0.50, 프롬프트 ≤100K). 강제 tool 호출은 thinking을 건너뛴다.
  intent: 'claude-haiku-5-5',
  // 2026-08-16 모델 상향(minju 승인 — "시간은 걸려도 매칭 품질"): 친족 생성 Sonnet 4.6 → Sonnet 5.
  // 공시가 $2/$10(4.6은 $3/$15)라 비용은 같거나 낮고(새 토크나이저 +30% 감안해도 ≈동일), 지식·회상이 넓다.
  kinship: 'claude-sonnet-5',
  // kinship 판정(lib/kinshipJudge.ts): Sonnet 4.6 → Opus 5(temp 0). 짧은 콜(≈3k in / 0.9k out)이라
  // 상위 모델 단가($5/$25)에도 +$0.03/건 수준. 원형 공유 판별은 음악 지식이 핵심이라 여기에 최상위를 쓴다.
  judge: 'claude-opus-5',
  // 시드 dossier(lib/dossier.ts): Haiku + 서버측 web_search. 리서치·요약이라
  // 음악 판단이 아니고, 검색 왕복이 지연의 본체라 빠른 모델이 맞다.
  // 2026-12-09: Haiku 5.5 — thinking이 기본 on이라 dossier.ts에서 effort low + max_tokens 상향.
  dossier: 'claude-haiku-5-5',
} as const
