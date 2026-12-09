import { z } from 'zod'
import { anthropic, MODELS } from './anthropic'
import { analyzeProgression, exemplarsFor, keyToString } from './harmony'
import { usageOf, type UsageLedger } from './usage'

/*
 * Seed dossier — 시드 곡의 "웹에서 확인 가능한 사실"을 Sonnet 콜 전에 모아 넣는다.
 *
 * 왜 (2026-08-15 조사):
 *   - Spotify audio-features가 신규 앱에 막혀 화성/토널 입력이 0이다. Sonnet은
 *     니치 시드(예: 한로로 "입춘")의 코드 진행을 모르고, 모르면 가장 흔한 진행
 *     (I–V–vi–IV)을 사전확률로 채워 넣는다. 그런데 웹 검색 결과 메타데이터에는
 *     코드가 그대로 있었다(Chordify: "F, Am, Bb, Bbm, key F"). 코드를 *주면*
 *     장치(IV→iv 차용)를 읽고 추론하는 건 잘한다 — 부족한 건 지식이 아니라 입력.
 *   - 프롬프트 1순위 신호가 "외부 사실"인데 그것도 모델 기억에만 기대고 있었다.
 *     평론이 이미 짚은 비교(온음: 입춘 후렴 ↔ Creep)를 모델이 몰라 못 쓰는 케이스.
 *
 * 어떻게: Haiku 4.5 + Anthropic 서버측 web_search(최대 3회, $10/1k 검색)로
 *   ① 코드/키(출처 필수) ② 평론·인터뷰의 검증 가능한 사실 ≤4 ③ 평론이 비교한 곡 ≤3 을
 *   JSON으로 받는다. 로마숫자·장치는 LLM에 시키지 않고 lib/harmony.ts가 코드명+키로
 *   결정적으로 계산한다(Haiku가 도수를 틀렸다). 검색 결과에
 *   없는 건 넣지 말라고 못 박는다(추측 금지 — 이 모듈의 존재 이유).
 *
 * 경계:
 *   - best-effort. 실패/타임아웃이면 null — 큐레이션은 dossier 없이 진행한다.
 *   - 15s 캡: 시드 컨텍스트 빌드와 병렬로 돌지만 Sonnet 콜 *앞*이라 wall-clock에
 *     그대로 더해진다(하드캡 100s: seed 1 + dossier ≤15 + Sonnet ~45 + 검증·판정
 *     ~12 + 저장). 캡을 넘긴 dossier는 버린다.
 *   - 인메모리 캐시(24h, 200건): 같은 시드 재요청·테스트 반복에서 검색 비용을 아낀다.
 *     Vercel Fluid 인스턴스가 살아 있는 동안만 유효 — DB 캐시는 후속(docs/seed-dossier.md).
 *   - SEED_DOSSIER=0 이면 비활성(비용/지연 A/B용).
 *   - SEED_DOSSIER_EXEMPLARS=1 일 때만 장치 대표곡(lib/harmony.ts DEVICE_EXEMPLARS)을
 *     프롬프트에 주입한다. 기본 off — 2026-08-16 교차검증: 이 목록이 벤치 정답과 겹쳐
 *     "held-out" 수치를 오염시켰고(final 22 hit 중 16이 주입 곡), 키 추정 오탐이 곡 5개로
 *     증폭됐다. 켜더라도 keyGuessed면 주입하지 않고, 판정 콜에는 보이지 않는다
 *     (renderDossierForJudge).
 *   - 인용 규약: 웹 검색 결과를 재가공해 사용자에게 보여줄 때는 출처를 표시해야 한다
 *     (Anthropic 문서). 지금은 dossier가 프롬프트 입력으로만 쓰이고 sonic_link가
 *     그 사실을 서술할 수 있으므로, 출처 URL을 pipeline_stats.dossier.sources에 남긴다.
 *     UI에 "출처" 노출은 후속.
 */

export const DOSSIER_TIMEOUT_MS = 20_000 // 2026-08-16: 15s → 20s
const DOSSIER_MAX_SEARCHES = 3
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CACHE_MAX = 200

export const isSeedDossierEnabled = () => process.env.SEED_DOSSIER !== '0'
/** 장치 대표곡 주입 스위치 — 기본 off (위 헤더 주석). 호출 시점 평가(모듈 스코프 읽기 금지). */
export const isExemplarsEnabled = () => process.env.SEED_DOSSIER_EXEMPLARS === '1'
/** 인메모리 캐시 우회(벤치 반복 측정용 — 같은 시드의 회차별 dossier 분산을 재려면 켠다). */
export const isDossierCacheEnabled = () => process.env.SEED_DOSSIER_CACHE !== '0'
/** 캐시 키 접두 — harmony 규칙/렌더가 바뀌면 올려서 같은 프로세스의 옛 분석이 안 살아남게. */
const DOSSIER_VERSION = 'v2'

const ChordsSchema = z.object({
  raw: z.string().min(1),
  key: z.string().nullable().optional(),
  roman: z.string().nullable().optional(),
  device: z.string().nullable().optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
  source: z.string().nullable().optional(),
})

const TempoSchema = z.object({
  bpm: z.number().int().min(30).max(300).nullable().optional(),
  /** "4/4", "6/8", "3/4", "12/8" */
  meter: z.string().nullable().optional(),
  /** 출처가 적은 필: "shuffle", "straight", "half-time", "swing" 등 */
  feel: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
})

const DossierSchema = z.object({
  chords: ChordsSchema.nullable().optional(),
  tempo: TempoSchema.nullable().optional(),
  facts: z
    .array(z.object({ text: z.string().min(1), source: z.string().nullable().optional() }))
    .max(6)
    .optional(),
  similar_claimed: z
    .array(
      z.object({
        artist: z.string().min(1),
        track: z.string().min(1),
        why: z.string().optional(),
        source: z.string().nullable().optional(),
      })
    )
    .max(4)
    .optional(),
})

export type SeedDossier = {
  /** keyGuessed: 출처 키가 없거나 코드와 안 맞아 첫 코드로 추정한 경우 — 장치는 참고만. */
  chords: (z.infer<typeof ChordsSchema> & { keyGuessed?: boolean }) | null
  /** 템포/박자 — 코드 사이트가 같이 적어둔 경우만(추가 검색 없음). 없으면 null. */
  tempo: z.infer<typeof TempoSchema> | null
  facts: { text: string; source: string | null }[]
  similarClaimed: { artist: string; track: string; why: string; source: string | null }[]
  /** 감지된 화성 장치의 대표곡(lib/harmony.ts DEVICE_EXEMPLARS, 시드 제외) — 코드→곡
   * 역방향 회수 약점을 메우는 참고 목록. 프롬프트에 "같은 장치로 알려진 곡"으로 들어간다. */
  sameDeviceSongs: string[]
  /** 검색 결과·인용에서 모은 출처 URL(중복 제거) */
  sources: string[]
  searches: number
  ms: number
}

export type DossierResult =
  | { status: 'ok'; dossier: SeedDossier; cached: boolean }
  | { status: 'empty'; ms: number; searches: number }
  | { status: 'timeout' | 'failed'; ms: number; error: string }
  | { status: 'disabled' }

const SYSTEM = `너는 음악 리서치 어시스턴트다. 시드 곡 하나에 대해 **웹에서 확인 가능한 사실만** 모아 JSON으로 답한다. 검색은 최대 ${DOSSIER_MAX_SEARCHES}회.

할 일:
1) 코드 진행: "<아티스트> <곡> chords"(영문) 또는 "<아티스트> <곡> 코드"(한국어)로 검색해 Chordify·Ultimate Guitar·악보 사이트 결과에서 **사용 코드와 키**를 읽어라. 결과끼리 다르면 confidence를 낮춰라. 검색 결과에 코드가 없으면 chords는 null — 절대 짐작하지 마라(흔한 진행을 기본값으로 쓰는 것 금지).
2) 키: 출처에 키가 적혀 있으면 key에 그대로("F major", "D minor" 형태). 없으면 null. **템포/박자**: 같은 검색 결과(코드 사이트·악보)에 BPM·박자·필(shuffle/straight/half-time)이 적혀 있으면 tempo에 그대로 옮겨라(bpm 정수, meter "4/4" 형태). 검색 결과에 없으면 tempo는 null — 추가 검색으로 찾지 말고 짐작하지 마라. **로마숫자 분석은 하지 마라** — 시스템이 코드명과 키로 계산한다. raw에는 곡의 주요 섹션 코드를 등장 순서대로, 코드명만 "–"로 이어서 적어라(예: "F–Am–Bb–Bbm"). **장/단·7th 표기를 출처 그대로 보존하라** — Cm과 C, Gm과 G는 다른 코드다(단조 표기가 빠지면 파헬벨 진행이 감지되지 않는다). 출처에 대문자 로마자나 캐포 표기가 섞여 있으면 실제 코드명으로.
3) 외부 사실: 평론·인터뷰·위키·기사에서 이 곡(또는 이 아티스트의 이 곡과 직접 관련된) 영향 관계·평론가가 비교한 곡·프로듀서·샘플·커버 등 검증 가능한 사실 최대 4개. 각 사실에 출처 URL. 검색 결과에 없는 사실은 넣지 마라.
4) similar_claimed: 평론/기사/위키가 **명시적으로** 이 곡과 비교하거나 유사하다고 쓴 곡 최대 3개(네 의견 금지). 왜 그렇게 썼는지 한 구절과 출처.

답은 아래 형태의 JSON 코드블록 하나로만. 다른 설명 문장은 쓰지 마라.
\`\`\`json
{"chords": {"raw": "F–Am–Bb–Bbm", "key": "F major", "confidence": "high", "source": "https://..."}, "tempo": {"bpm": 76, "meter": "4/4", "feel": "straight", "source": "https://..."} | null, "facts": [{"text": "...", "source": "https://..."}], "similar_claimed": [{"artist": "...", "track": "...", "why": "...", "source": "https://..."}]}
\`\`\`
chords를 못 찾았으면 "chords": null. facts/similar_claimed는 없으면 빈 배열.`

type CacheEntry = { at: number; result: DossierResult }
const cache = new Map<string, CacheEntry>()

function cacheKey(seed: { trackId: string }): string {
  return `${DOSSIER_VERSION}:${seed.trackId}`
}

function cacheGet(key: string): DossierResult | null {
  const e = cache.get(key)
  if (!e) return null
  if (Date.now() - e.at > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  return e.result
}

function cacheSet(key: string, result: DossierResult): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { at: Date.now(), result })
}

function extractJson(text: string): unknown {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fence ? fence[1] : text
  const a = body.indexOf('{')
  const b = body.lastIndexOf('}')
  if (a < 0 || b < a) throw new Error('no json object')
  return JSON.parse(body.slice(a, b + 1))
}

function renderChordsLine(d: SeedDossier): string {
  if (!d.chords) return '- 코드: 정보 없음 (검색 결과에 코드 차트가 없었다 — 진행을 짐작하지 마라)'
  const c = d.chords
  const device = c.device ? ` — 장치: ${c.device}${c.keyGuessed ? ' (키를 코드에서 추정했으므로 참고만 — 확정 사실로 쓰지 마라)' : ''}` : ''
  return `- 코드: ${c.raw}${c.key ? ` (키 ${c.key})` : ''}${c.roman ? ` = ${c.roman}` : ''}${device}${c.confidence ? ` [확신 ${c.confidence}]` : ''}`
}

function renderTempoLine(d: SeedDossier): string | null {
  const t = d.tempo
  if (!t || (t.bpm == null && !t.meter && !t.feel)) return null
  const parts = [t.bpm != null ? `${t.bpm} BPM` : null, t.meter ?? null, t.feel ?? null].filter(Boolean)
  return `- 템포/박자: ${parts.join(' · ')} (출처 표기 그대로 — 템포·박자·필 원형의 근거)`
}

/** 생성 콜용 렌더(kinship.ts): 코드/장치 + 외부 사실 + 평론 비교곡 + (스위치 on일 때) 장치 대표곡. */
export function renderDossierForPrompt(d: SeedDossier): string {
  const lines: string[] = [renderChordsLine(d)]
  const tempoLine = renderTempoLine(d)
  if (tempoLine) lines.push(tempoLine)
  for (const f of d.facts.slice(0, 4)) lines.push(`- 외부 사실: ${f.text}`)
  for (const s of d.similarClaimed.slice(0, 3)) {
    lines.push(`- 평론이 비교한 곡: ${s.artist} — ${s.track}${s.why ? ` (${s.why})` : ''}`)
  }
  if (d.sameDeviceSongs.length) {
    lines.push(
      `- 같은 화성 장치로 알려진 곡(참고 목록 — 시드별 정답이 아니라 장치의 레퍼런스다. 후보로 검토하되 시드와 실제로 맞는지, 표기가 정확한지는 네가 판단): ${d.sameDeviceSongs.join(' / ')}`
    )
  }
  return lines.join('\n')
}

/**
 * 판정 콜용 렌더(kinshipJudge.ts): 코드/장치와 외부 사실만. 평론 비교곡·장치 대표곡은
 * 뺀다 — 생성 콜이 그 목록에서 뽑은 후보를 판정이 같은 목록을 보고 채점하면 앵커가
 * 되기 때문(2026-08-16 교차검증, 각도3 S10·codex R2).
 */
export function renderDossierForJudge(d: SeedDossier): string {
  const lines: string[] = [renderChordsLine(d)]
  const tempoLine = renderTempoLine(d)
  if (tempoLine) lines.push(tempoLine)
  for (const f of d.facts.slice(0, 4)) lines.push(`- 외부 사실: ${f.text}`)
  return lines.join('\n')
}

/**
 * 시드 dossier를 만든다. 절대 throw하지 않는다.
 */
export async function buildSeedDossier(args: {
  seed: { trackId: string; name: string; artist: string; album: string; year: number }
  spotifyGenres?: string[]
  signal?: AbortSignal
  timeoutMs?: number
  ledger?: UsageLedger
}): Promise<DossierResult> {
  if (!isSeedDossierEnabled()) return { status: 'disabled' }
  const key = cacheKey(args.seed)
  const hit = isDossierCacheEnabled() ? cacheGet(key) : null
  if (hit && hit.status === 'ok') return { ...hit, cached: true }
  // 빈 결과도 캐시에서 읽는다(negative cache) — 예전엔 쓰기만 하고 안 읽어 슬롯만
  // 먹고 같은 시드가 매번 검색비를 다시 냈다.
  if (hit && hit.status === 'empty') return hit

  const timeoutMs = args.timeoutMs ?? DOSSIER_TIMEOUT_MS
  const t0 = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('dossier timeout')), timeoutMs)
  const signal = args.signal
    ? AbortSignal.any([args.signal, controller.signal])
    : controller.signal
  const { seed } = args
  const user = [
    `시드 곡: "${seed.name}" by ${seed.artist} — 앨범 ${seed.album} (${seed.year})`,
    args.spotifyGenres?.length ? `Spotify 아티스트 장르: ${args.spotifyGenres.join(', ')}` : '',
    '',
    '위 곡의 코드/키, 외부 사실, 평론이 비교한 곡을 JSON으로.',
  ]
    .filter(Boolean)
    .join('\n')

  try {
    const apiCall = anthropic().messages.create(
      {
        model: MODELS.dossier,
        // Haiku 5.5: thinking 토큰도 max_tokens에 포함되고 토크나이저가 +30% — 1200이면 JSON이 잘릴 수 있어 3000,
        // 20s 캡 안에 들도록 effort low(SDK 1.x는 temperature를 받지 않는다).
        max_tokens: 3000,
        output_config: { effort: 'low' },
        system: SYSTEM,
        tools: [
          {
            type: 'web_search_20250305',
            name: 'web_search',
            max_uses: DOSSIER_MAX_SEARCHES,
          },
        ],
        messages: [{ role: 'user', content: user }],
      },
      { signal }
    )
    // 백스톱 race: SDK가 abort signal을 흘리는 런타임(lib/kinship.ts callSonnet의
    // 관측)에서도 캡+1s에는 반드시 빠져나온다 — dossier는 Sonnet 앞이라 여기서
    // 매달리면 예산 전체가 죽는다.
    let backstopId: ReturnType<typeof setTimeout> | undefined
    const backstop = new Promise<never>((_, reject) => {
      backstopId = setTimeout(() => reject(new Error('dossier timeout (local race)')), timeoutMs + 1_000)
    })
    let resp: Awaited<typeof apiCall>
    try {
      resp = await Promise.race([apiCall, backstop])
    } finally {
      clearTimeout(backstopId)
    }
    const ms = Date.now() - t0
    const searches = resp.usage?.server_tool_use?.web_search_requests ?? 0
    args.ledger?.add('dossier', usageOf(resp, MODELS.dossier))
    const sources = new Set<string>()
    let text = ''
    for (const b of resp.content) {
      if (b.type === 'text') {
        text += b.text
        for (const c of b.citations ?? []) {
          if (c.type === 'web_search_result_location' && c.url) sources.add(c.url)
        }
      } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const r of b.content) {
          if (r.type === 'web_search_result' && r.url) sources.add(r.url)
        }
      }
    }
    let parsed: z.infer<typeof DossierSchema>
    try {
      parsed = DossierSchema.parse(extractJson(text))
    } catch (e) {
      console.log(
        `[dossier] parse failed after ${ms}ms (searches=${searches}): ${e instanceof Error ? e.message : String(e)}`
      )
      const r: DossierResult = { status: 'failed', ms, error: 'parse' }
      return r
    }
    // 로마숫자·장치는 결정적으로 계산해 LLM 분석을 덮어쓴다(Haiku가 도수를 틀림).
    let chords: SeedDossier['chords'] = parsed.chords ?? null
    let sameDeviceSongs: string[] = []
    if (chords) {
      const an = analyzeProgression(chords.raw, chords.key)
      if (an) {
        chords = {
          ...chords,
          key: keyToString(an.key) + (an.keyGuessed ? ' (추정)' : ''),
          roman: an.roman,
          device: an.devices.length ? an.devices.join(' / ') : null,
          keyGuessed: an.keyGuessed,
        }
        // 대표곡 주입은 스위치 on + 키가 출처(또는 상대조)로 확정됐을 때만.
        if (isExemplarsEnabled() && !an.keyGuessed) {
          sameDeviceSongs = exemplarsFor(an.devices, seed.artist, seed.name)
        }
      } else {
        console.log(`[dossier] chords "${chords.raw}" 파싱 불가(코드 2개 미만) — 로마숫자/장치 없음`)
        chords = { ...chords, roman: null, device: null }
      }
    }
    const tempo = parsed.tempo && (parsed.tempo.bpm != null || parsed.tempo.meter || parsed.tempo.feel) ? parsed.tempo : null
    const dossier: SeedDossier = {
      chords,
      tempo,
      facts: (parsed.facts ?? []).map((f) => ({ text: f.text, source: f.source ?? null })),
      similarClaimed: (parsed.similar_claimed ?? []).map((s) => ({
        artist: s.artist,
        track: s.track,
        why: s.why ?? '',
        source: s.source ?? null,
      })),
      sameDeviceSongs,
      sources: [...sources].slice(0, 12),
      searches,
      ms,
    }
    for (const s of [dossier.chords?.source, ...dossier.facts.map((f) => f.source), ...dossier.similarClaimed.map((s) => s.source)]) {
      if (s && !dossier.sources.includes(s)) dossier.sources.push(s)
    }
    const empty = !dossier.chords && !dossier.tempo && dossier.facts.length === 0 && dossier.similarClaimed.length === 0
    console.log(
      `[dossier] ${ms}ms searches=${searches} chords=${dossier.chords ? `${dossier.chords.raw}${dossier.chords.roman ? ` (${dossier.chords.roman})` : ''}` : 'none'} tempo=${dossier.tempo ? `${dossier.tempo.bpm ?? '?'}bpm/${dossier.tempo.meter ?? '?'}` : 'none'} facts=${dossier.facts.length} similar=${dossier.similarClaimed.length}`
    )
    const result: DossierResult = empty
      ? { status: 'empty', ms, searches }
      : { status: 'ok', dossier, cached: false }
    if (isDossierCacheEnabled()) cacheSet(key, result)
    return result
  } catch (err) {
    const ms = Date.now() - t0
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`[dossier] FAILED after ${ms}ms: ${msg}`)
    return { status: /timeout|abort/i.test(msg) ? 'timeout' : 'failed', ms, error: msg }
  } finally {
    clearTimeout(timer)
  }
}
