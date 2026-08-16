import { z } from 'zod'
import { anthropic, MODELS, supportsTemperature } from './anthropic'
import type { Category, SeedContext } from './kinship'
import { usageOf, type UsageLedger } from './usage'

/*
 * Kinship fit judge — 후보 풀을 "평가 모드"로 다시 채점한다.
 *
 * 왜 따로 부르나 (2026-08-15 실측):
 *   - 생성 콜 안에서 매긴 fit/kinship_rank는 회상 순서와 거의 일치했다
 *     (rank 1,2,3 ≈ 떠오른 순서 1,2,3; fit도 순서따라 9,8,7…). 즉 "먼저 떠오른
 *     대표곡"이 그대로 1위가 되는 구멍이 생성 콜 안에서는 안 닫힌다.
 *   - 같은 모델(Sonnet 4.6)이라도 생성 프롬프트 없이 (시드, 후보) 적합도만 물으면
 *     변별력 있게 답했다(NewJeans "Attention" ↔ Glory Box: 생성 콜은 "정확히 같은
 *     온도"로 뽑았지만 평가 콜은 2/10). 생성과 평가를 분리하면 프로토타입 우선
 *     편향이 상당 부분 빠진다.
 *
 * 설계 (2026-08-16 교차검증 반영 — "blind"의 실제 범위를 정직하게):
 *   - 입력은 시드 컨텍스트 + 검증 통과 kinship 후보의 메타(artist/track/album/
 *     year)만. 생성 콜의 sonic_link(=주장)는 안 준다 — 주장을 채점하는 게 아니라
 *     곡 자체를 채점해야 앵커링이 안 생긴다.
 *   - 후보 순서는 **셔플**한다(id 해시 기준, 결정적) — 입력 순서=회상 순서면
 *     위치 편향으로 회상 순서가 다시 새어 들어온다.
 *   - dossier는 **판정용 렌더**(lib/dossier.ts renderDossierForJudge: 코드/장치·외부
 *     사실만)를 쓴다. 평론 비교곡·장치 대표곡 목록은 생성 콜이 후보를 뽑은 원천이라
 *     판정이 같은 목록을 보면 그 후보를 높게 주는 앵커가 된다.
 *   - 생성 콜의 seed_archetypes는 **"생성기의 가설"**로 명시해서 준다(루브릭이자
 *     앵커 — 판정이 먼저 스스로 공유점을 찾고, 가설과 맞는지/가설 자체가 틀렸는지를
 *     적게 한다). 완전히 숨기는 조건은 A/B arm(docs/archetype-bench.md).
 *   - temperature 0(4세대까지 — 5세대 모델은 파라미터 자체를 거부해 생략), 짧은 시스템 프롬프트(캐시 안 함), tool 강제, 60s 캡 + 백스톱 race.
 *   - best-effort: 실패/타임아웃/모르는 곡은 호출자가 생성 fit으로 폴백한다.
 *     known=false(그 곡을 모른다)면 fit을 쓰지 않는다 — 딥컷을 "몰라서 낮게"
 *     매기면 딥컷 철학과 충돌하므로 모르는 곡은 판정 보류가 맞다.
 *   - 모델 분리 규약(CLAUDE.md 7): 의도=Haiku, 친족 생성=Sonnet 5, 판정=Opus 5(2026-08-16 상향 —
 *     음악 지식이 필요한 자리라 최상위를 쓴다; 예전엔 생성과 같은 Sonnet 4.6). 판정 모델이 생성보다
 *     강하면 "생성 순서 편향"뿐 아니라 생성 모델의 회상 편향 일부도 걸러진다.
 */

export const KINSHIP_JUDGE_TIMEOUT_MS = 60_000 // 2026-08-16: 15s → 60s (하드캡 240s, Opus 5 + 전 카테고리 후보 ~15곡)

const JUDGE_SYSTEM = `너는 음악 평론가다. 시드 곡 하나와 4 카테고리(influence / peer / descendant / kinship) 후보 곡 목록을 받아 후보마다 fit(0~10)을 매긴다. 후보는 다른 모델이 뽑은 제안이고, 네 채점으로 카테고리별 상위만 노출된다 — 후보끼리 서로 비교 가능하게 매기고 전부 같은 점수를 주지 마라.

[influence / peer / descendant 후보 — 계보 적합도]
이 곡이 시드의 영향원(influence: 시드가 실제로 흡수했을 선배 곡) / 동시대(peer: 같은 시기·같은 정체성의 곡) / 후속(descendant: 시드의 사운드를 계승한 후배 곡)으로 얼마나 타당한가.
- 근거의 세기: 직접적 계보 사실(영향 언급·같은 프로듀서/씬/레이블·명시적 계승·샘플링) > 같은 원형·장르 근접 + 시대 방향 일치 > 정조 인상만. 사실을 확실히 알 때만 사실로 치고, 모르면 원형·장르·시대로만 매겨라.
- 시대 방향이 카테고리와 어긋나면(영향원인데 시드보다 뒤, 후속인데 시드보다 앞) ≤3. peer는 시드와 10년 안팎이어야 한다.
- 어느 시드에나 붙는 장르 대표곡보다 이 시드의 구체 요소(그루브·편성·구조·창법)와 맞는 곡을 높게. 유명세는 점수가 아니다.
- archetype/shared_count는 적지 않는다(kinship 전용). why에는 계보 근거 한 구절.

[kinship 후보 — 원형 공유]
kinship = 장르·시대·국적이 달라도 이름 붙일 수 있는 음악적 원형(그루브·보컬 발성·화성 장치·구조적 사건·텍스처·템포/박자)을 실제로 공유하는 친족. 정조가 비슷한 것은 근거가 아니다.

각 kinship 후보에 대해 시드와의 **실제 음악적 일치도** fit(0~10)을 매겨라. 기준은 **원형(archetype) 공유**다:
- 먼저 네가 아는 두 곡의 실체에서 **이름 붙일 수 있는 공유점**(그루브 원형·보컬 발성 모드·화성 장치·구조적 사건·텍스처 정체성)을 스스로 찾아라. 그 다음 "시드 원형 가설" 목록이 주어져 있으면 네가 찾은 공유점이 그중 어떤 것들과 맞는지 대조하라 — 가설은 다른 모델의 제안이지 정답이 아니다. archetype 필드에는 네가 실제로 확인한 공유 원형 이름을 **전부** " / "로 이어 적고(없으면 "없음"), shared_count에 그 개수를 적어라. 가설이 틀렸다고 보면 그렇게 적어라.
- **공유 원형이 많을수록 높게**: 확실한 공유 원형 1개 → 6~7, 2개 → 8~9, 3개 이상 → 9~10. 정조·장르 인상만 비슷하고 이름 붙일 원형이 없으면 ≤5. 장르-정의적 특징은 개수에 세지 않는다.
- **뭉뚱그린 텍스처·발성·구조 원형은 세지 마라**: "드라이 어쿠스틱 텍스처", "속삭임 보컬", "리버브 워시", "스트로픽 반복", "후렴 폭발 없음"처럼 두 요소 미만으로 적힌 가설은 수백 곡에 붙는 말이다. 세부 요소(악기·주법·공간 / 음역·다이내믹·프레이징 / 형식 + 그 곡만의 특정 사건)까지 실제로 같을 때만 공유로 세고, 그렇지 않으면 archetype에 적지 말고 shared_count에도 넣지 마라. 텍스처·발성·(형식뿐인) 구조만 공유하고 그루브·화성·특정 구조 사건·템포 원형을 하나도 공유하지 않으면 최대 6.
- **만능곡 점검**: 유명세·도약의 크기·"장르 대표곡" 지위는 점수에 넣지 마라. 그 후보가 이 시드와 비슷한 온도의 다른 시드 아무거나에도 붙을 곡이면(조용한 어쿠스틱 시드마다 나오는 인디 포크 발라드, 어두운 시드마다 나오는 트립합 대표곡), 시드의 구체 요소(구간 사건·장치·BPM·주법)와 실제로 맞는지 다시 보고, 못 대면 "없음"·≤5.
- **하드 룰:** 후보가 시드와 **같은 장르이면서 발매 연도 차 10년 미만**이면 공유 원형이 무엇이든 fit ≤5(그건 peer다). 예외는 하나 — 공유 원형이 그 장르의 정의적 특징이 아니라 장르 밖에서도 성립하는 특정 화성 장치·특정 그루브 원형·발성 모드이고 그 곡이 그 장르 안에서도 이례적일 때만 6~7까지. 장르만 같고 시대가 다르면 이 룰은 적용하지 않되, 공유 원형이 장르-정의적 특징뿐이면 ≤5.
- 후보끼리 서로 비교 가능하게 매겨라. 전부 같은 점수는 안 된다 — 가장 강한 1~2곡과 나머지가 갈려야 한다.
- 그 곡을 확실히 모르면 known=false로 표시하고 fit은 5로 둬라(판정 보류 — 호출자가 무시한다). 아는 척하지 마라. 후보 목록 순서는 무작위다 — 순서를 신호로 쓰지 마라.
- why는 30자 이내 한 구절(시드의 구체 요소 하나). 길게 쓰지 마라 — 응답이 잘린다.

공통: 그 곡을 확실히 모르면 known=false, fit 5(판정 보류). 후보 목록 순서는 무작위다 — 순서를 신호로 쓰지 마라. submit_kinship_fit tool로만 답하라.`

const JUDGE_TOOL = {
  name: 'submit_kinship_fit',
  description: '후보별 kinship 적합도 판정을 제출한다.',
  input_schema: {
    type: 'object' as const,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'fit', 'known', 'why'],
          properties: {
            id: { type: 'string' },
            fit: { type: 'integer', minimum: 0, maximum: 10 },
            known: { type: 'boolean' },
            why: { type: 'string' },
            archetype: {
              type: 'string',
              description: '이 후보가 시드와 실제로 공유하는 원형 이름 전부(" / "로 구분, 네가 확인한 것). 없으면 "없음".',
            },
            shared_count: {
              type: 'integer',
              minimum: 0,
              description: '공유 원형 개수(장르-정의적 특징 제외). archetype이 "없음"이면 0.',
            },
          },
        },
      },
    },
  },
}

const JudgeSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      fit: z.number().int().min(0).max(10),
      known: z.boolean(),
      why: z.string(),
      archetype: z.string().optional(),
      shared_count: z.number().int().min(0).optional(),
    })
  ),
})

export type JudgeCandidate = {
  id: string
  /** 후보의 카테고리 — kinship은 원형 공유, 나머지는 계보 적합도 루브릭으로 채점된다(2026-08-16 전 카테고리 판정). */
  category: Category
  artist: string
  track: string
  album: string | null
  year: number | null
}

export type JudgeVerdict = { fit: number; known: boolean; why: string; archetype?: string; sharedCount?: number }

export type JudgeResult =
  | { status: 'ok'; verdicts: Map<string, JudgeVerdict>; ms: number; /** 후보 중 판정을 돌려받은 비율(1=전부) */ coverage: number }
  | { status: 'timeout' | 'failed'; ms: number; error: string }

/** 결정적 셔플: id의 FNV-1a 해시로 정렬 — 회상 순서와 무관하고, 같은 입력이면 같은 순서(재현 가능). */
function shuffleDeterministic<T extends { id: string }>(items: T[]): T[] {
  const h = (s: string) => {
    let x = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      x ^= s.charCodeAt(i)
      x = Math.imul(x, 0x01000193) >>> 0
    }
    return x
  }
  return [...items].sort((a, b) => h(a.id) - h(b.id) || a.id.localeCompare(b.id))
}

const CATEGORY_LABEL: Record<Category, string> = {
  influence: 'influence 후보 (시드의 영향원 — 시드보다 앞선 곡이어야 한다)',
  peer: 'peer 후보 (시드의 동시대 — 연도 차 10년 안팎)',
  descendant: 'descendant 후보 (시드의 후속 — 시드보다 뒤인 곡이어야 한다)',
  kinship: 'kinship 후보 (순서 무작위 — 원형 공유로 채점)',
}
const renderCand = (c: JudgeCandidate) =>
  `- id=${c.id} :: ${c.artist} — "${c.track}"${c.album ? ` (${c.album}${c.year ? `, ${c.year}` : ''})` : c.year ? ` (${c.year})` : ''}`

function renderJudgeUser(ctx: SeedContext, cands: JudgeCandidate[]): string {
  const byCat = (cat: Category) => cands.filter((c) => c.category === cat)
  const lineage = (['influence', 'peer', 'descendant'] as const).flatMap((cat) => {
    const list = byCat(cat)
    return list.length ? [`${CATEGORY_LABEL[cat]}:`, ...list.map(renderCand), ''] : []
  })
  const kin = byCat('kinship')
  const lines = [
    `시드 곡: "${ctx.track.name}" by ${ctx.track.artist} — ${ctx.track.album} (${ctx.track.year})`,
    `Spotify 아티스트 장르: ${ctx.spotifyGenres.length ? ctx.spotifyGenres.join(', ') : '정보 없음'}`,
    `Last.fm 트랙 태그: ${ctx.lastfmTrackTags.length ? ctx.lastfmTrackTags.slice(0, 10).join(', ') : '정보 없음'}`,
    ...(ctx.seedArchetypes?.length
      ? [`시드 원형 가설 (다른 모델의 제안 — 정답이 아니다. 네가 찾은 공유점과 대조만 하라): ${ctx.seedArchetypes.join(' / ')}`]
      : []),
    ...(ctx.dossierJudge
      ? [`시드 dossier (웹에서 확인한 사실 — 코드/장치가 있으면 진행 일치도도 fit에 반영하라):`, ctx.dossierJudge]
      : []),
    ``,
    ...lineage,
    ...(kin.length ? [`${CATEGORY_LABEL.kinship}:`, ...kin.map(renderCand), ''] : []),
    `각 후보의 fit(0~10)·known·why를 제출하고, kinship 후보에는 archetype(공유 원형 전부)·shared_count도 적어라. 후보 수: ${cands.length} — 전부 판정하라.`,
  ]
  return lines.join('\n')
}

/**
 * 검증 통과 kinship 후보들을 재채점한다. 절대 throw하지 않는다 —
 * 실패는 status로 돌려주고 호출자가 생성 fit으로 폴백한다.
 */
export async function judgeKinshipFit(args: {
  ctx: SeedContext
  candidates: JudgeCandidate[]
  signal?: AbortSignal
  timeoutMs?: number
  ledger?: UsageLedger
}): Promise<JudgeResult> {
  const { ctx, signal: outer, ledger } = args
  const candidates = shuffleDeterministic(args.candidates)
  const timeoutMs = args.timeoutMs ?? KINSHIP_JUDGE_TIMEOUT_MS
  const t0 = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('judge timeout')), timeoutMs)
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal
  let backstopId: ReturnType<typeof setTimeout> | undefined
  try {
    const apiCall = anthropic().messages.create(
      {
        model: MODELS.judge,
        // 후보 7곡 × (id+fit+known+30자 why+archetype ≈ 80tok) ≈ 600tok. 첫 검증에서 700이 긴 why 때문에
        // 절단돼 1200으로, 2026-08-16 Opus 5(새 토크나이저 +30%)·후보 풀 확대에 맞춰 2000으로.
        max_tokens: 2000,
        // Claude 5 세대는 temperature를 거부한다(400) — 5세대가 아닐 때만 0으로 고정.
        ...(supportsTemperature(MODELS.judge) ? { temperature: 0 } : {}),
        system: JUDGE_SYSTEM,
        tools: [JUDGE_TOOL],
        tool_choice: { type: 'tool', name: JUDGE_TOOL.name },
        messages: [{ role: 'user', content: renderJudgeUser(ctx, candidates) }],
      },
      { signal }
    )
    // 백스톱 race — SDK가 signal을 흘려도 캡+1s에 빠져나온다(lib/kinship.ts callSonnet과 동일).
    const backstop = new Promise<never>((_, reject) => {
      backstopId = setTimeout(() => reject(new Error('judge timeout (local race)')), timeoutMs + 1_000)
    })
    const resp = await Promise.race([apiCall, backstop])
    ledger?.add('judge', usageOf(resp, MODELS.judge))
    const ms = Date.now() - t0
    const tu = resp.content.find((b) => b.type === 'tool_use')
    if (!tu || tu.type !== 'tool_use') {
      console.log(`[judge] kinship fit FAILED after ${ms}ms: no tool_use (stop=${resp.stop_reason})`)
      return { status: 'failed', ms, error: 'no tool_use' }
    }
    const parsed = JudgeSchema.safeParse(tu.input)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const detail = issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown'
      console.log(`[judge] kinship fit FAILED after ${ms}ms: schema miss (${detail}, stop=${resp.stop_reason})`)
      return { status: 'failed', ms, error: `schema miss: ${detail}` }
    }
    const verdicts = new Map<string, JudgeVerdict>()
    const ids = new Set(candidates.map((c) => c.id))
    for (const it of parsed.data.items) {
      if (!ids.has(it.id)) continue // 모델이 id를 변형/날조한 항목은 버린다
      // shared_count가 없으면 archetype 문자열의 " / " 항목 수로 대신한다("없음"이면 0).
      const derivedCount = it.archetype && it.archetype.trim() !== '없음' ? it.archetype.split(' / ').filter((x) => x.trim()).length : 0
      verdicts.set(it.id, {
        fit: it.fit,
        known: it.known,
        why: it.why,
        ...(it.archetype ? { archetype: it.archetype } : {}),
        sharedCount: it.shared_count ?? derivedCount,
      })
    }
    const coverage = candidates.length ? verdicts.size / candidates.length : 1
    if (coverage < 0.6) {
      // 절반 넘게 빠지면 "판정된 곡만 우대"가 되므로 판정 전체를 폐기하고 폴백한다.
      console.log(`[judge] kinship fit ${ms}ms judged=${verdicts.size}/${candidates.length} — coverage too low, discarding`)
      return { status: 'failed', ms, error: `coverage ${verdicts.size}/${candidates.length}` }
    }
    console.log(
      `[judge] kinship fit ${ms}ms out=${resp.usage?.output_tokens ?? '?'}tok n=${candidates.length} judged=${verdicts.size}`
    )
    return { status: 'ok', verdicts, ms, coverage }
  } catch (err) {
    const ms = Date.now() - t0
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`[judge] kinship fit FAILED after ${ms}ms: ${msg}`)
    return {
      status: /timeout|abort/i.test(msg) ? 'timeout' : 'failed',
      ms,
      error: msg,
    }
  } finally {
    clearTimeout(timer)
    clearTimeout(backstopId)
  }
}
