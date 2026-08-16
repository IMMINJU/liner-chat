import type { Category, LinkDimension } from './kinship'
import type { UsageLedgerEntries } from './usage'
import type { LeapVerdict } from './leap'
import type { VerifyFailReason } from './spotify/catalog'

/*
 * curations.pipeline_stats (jsonb)에 저장되는 관측 데이터의 타입.
 *
 * 목적: leap 감사 Phase B(약도약 재분류) 결정과 verify 규칙 캘리브레이션에
 * 필요한 관측 데이터를 큐레이션 단위로 영속화한다. API 응답의 stats 계약
 * (CurateOk.stats)은 이 타입과 무관하게 현행 유지 — 상세는 DB에만 쌓인다.
 *
 * 이 파일은 **순수 타입 전용**이다. db/schema.ts가 이 타입을 $type으로
 * 참조하므로, 여기에 런타임 코드를 추가하면 drizzle-kit 컴파일 그래프에
 * 런타임 의존이 끌려 들어간다. import type만 쓸 것 (kinship/leap/catalog의
 * 런타임 의존은 type-only import라 컴파일 시 지워진다 — 순환 없음).
 *
 * shape을 바꿀 때는 v를 올리고 소비 코드가 v로 분기하게 한다.
 */

export type PipelineStatsV1 = {
  v: 1
  verify: {
    /** 1차 + 보충 합산 제안 수 */
    proposed: number
    /** 매치 규칙 통과 수 (합산) */
    verified: number
    /** 사유별 탈락 (infra 제외 — infra는 droppedByInfra로 별도) */
    failuresByReason: Record<VerifyFailReason, number>
    droppedAsDuplicate: number
    droppedByDiversity: number
    droppedByInfra: number
    /** 카테고리별 제안/수락 (1차 + 보충 합산) */
    byCategory: Record<Category, { proposed: number; accepted: number }>
    /** 자동 표기 보정으로 수락된 수 (verified에 포함됨 — 분리 계측용).
     * optional-additive라 v는 그대로 1 (v2는 output contract가 바뀔 때만). */
    canonicalized?: { album: number; year: number }
    /** 완화 게이트별 통과 수(verified에 포함, 한 곡이 여러 게이트면 각각 +1). 키는
     * lib/spotify/catalog.ts RELAX_KINDS(artist_contains/artist_entity/title_subtitle/
     * title_spelling/year_grace/edition/edition_comp). optional-additive(2026-08-16). */
    relaxed?: Record<string, number>
    /** 탈락 표본 (12캡): 어떤 곡의 어떤 표기가 왜 떨어졌는지 사후 분석용 —
     * 사유 카운트만으론 "무표기 리이슈 vs LLM 연도 오기" 같은 인과 구분이
     * 불가능해서 추가(1차 캘리브레이션 판독의 관측 공백). 주장 튜플은 LLM
     * 원문, nearest는 Spotify 최근접. infra_failure는 여기 안 들어간다. */
    failSamples?: {
      pass: 'first' | 'supplement'
      category: Category
      artist: string
      track: string
      album: string
      year: number
      reason: VerifyFailReason
      nearest?: {
        artist?: string
        track?: string
        album: string
        year: number | null
      }
    }[]
  }
  supplement: {
    /** 보충 Sonnet 콜이 실제로 나갔는가 */
    attempted: boolean
    /** attempted=false일 때만: 왜 안 나갔는가 */
    skippedReason?: 'no_deficit' | 'headroom'
    /** attempted=true일 때: 콜의 실제 결말 — 2차 배치 #43(29.8s 소모 후 빈
     * 반환)의 원인이 timeout/schema_miss/필터전멸 중 뭔지 구분 불가했던
     * 공백을 메운다. ok=곡 반환, empty=스키마 유효하나 0곡, filtered_empty=
     * 반환은 있었으나 요청 카테고리 필터 후 0곡, timeout/schema_miss/failed=
     * 콜 자체 실패 형태. */
    outcome?:
      | 'ok'
      | 'empty'
      | 'filtered_empty'
      | 'schema_miss'
      | 'timeout'
      | 'failed'
    /** 카테고리 필터 전 Sonnet이 반환한 곡 수 */
    rawReturned?: number
    /** 원 결핍 (peer piggyback 포함) — floor/게이트 판단의 근거는 항상 이쪽 */
    deficits?: { category: Category; want: number }[]
    /** 실제 요청량 = 결핍 +1(카테고리당 상한 3) — verify attrition 여유분.
     * deficits와 분리 저장해야 결핍 규모 분석이 안 부푼다. */
    requested?: { category: Category; want: number }[]
    /** 보충에서 최종 수락된 트랙 수 */
    added?: number
  }
  /** kinship-leap 감사 (Phase A log-only). kinship 픽이 없으면 필드 자체 생략 */
  leap?: {
    /** timeout = 5s race 패배(검증 증거가 조용히 사라지지 않게 기록),
     * skipped = 헤드룸 부족/abort로 시작 안 함, failed = 감사 자체 예외 */
    status: 'ok' | 'timeout' | 'failed' | 'skipped'
    verdicts?: LeapVerdict[]
  }
  /** 카테고리 시간축 감사 (log-only, 집행 없음): influence는 시드보다 앞,
   * descendant는 뒤가 정상(±2 슬랙). peer는 |Δ|>10만 관측. canonicalize된
   * 연도 기준이라 원발매연도 오차가 남을 수 있는 **품질 신호**이지 집행
   * 근거가 아니다. seedYear를 모르면 필드 생략. optional-additive — v 유지. */
  categoryTemporalAudit?: {
    influenceAfterSeed: number
    descendantBeforeSeed: number
    peerOutOfEra: number
    skippedUnknownYear: number
    /** 2026-08-16부터 verify 직후 reclassifyByEra로 실제 옮긴 수(집행). 위 세 카운트는 집행 뒤 잔여(0이 정상). */
    reclassified?: number
  }
  /** leap Phase B(B0, LEAP_PHASE_B=1일 때만): 집행 흔적. weak_leap 픽은
   * 카테고리를 바꾸지 않고 kinship floor 계산에서만 제외된다(비파괴).
   * 이때 감사는 1차 verify 직후라 보충 추가 kinship 픽은 미감사 —
   * supplementAudited: false가 그 블라인드스팟의 명시적 기록. */
  phaseB?: {
    weakExcluded: number
    supplementAudited: false
  }
  /** LLM 제안 전수 + 처리 결과 (1차+보충, 40캡). "제안 자체가 있었나 / 어느
   * 단계에서 잘렸나"를 사후에 답하기 위함 — failSamples(12캡)만으론 수락분과
   * 중복/다양성 드랍의 곡명이 안 남아 2026-08-15 조사에서 코드 정독으로 대신했다.
   * status: shown=사용자에게 노출, surplus=검증 통과했지만 kinship fit 선별에서
   * 밀림, verify_failed=매치 규칙 탈락(reason), duplicate=시드/중복/체인,
   * diversity=아티스트 캡, infra=429/5xx/타임아웃. optional-additive — v 유지. */
  proposals?: {
    pass: 'first' | 'supplement'
    category: Category
    artist: string
    track: string
    fit?: number
    /** kinship 후보만: LLM 명시 순위(1=최강). 배열 순서(=회상 순서)와 비교하면
     * "먼저 떠오른 곡이 그대로 1위인가"를 볼 수 있다. */
    rank?: number
    /** kinship 후보만: 별도 blind 판정 콜(lib/kinshipJudge.ts)의 fit. 판정이
     * 없거나 그 곡을 모른다고 했으면 생략. 생성 fit(fit)과 나란히 두면 생성-평가
     * 괴리(회상 순서 편향)를 곡 단위로 볼 수 있다. */
    fitJudge?: number
    /** LLM이 확신해 적은 후보 곡의 진행(로마숫자). dossier 장치와 대조용. */
    progression?: string
    /** kinship 후보: 생성 콜이 적은 "공유 원형"(seed_archetypes 중 하나). */
    sharedArchetype?: string
    /** kinship 후보: 판정 콜이 본 공유 원형 전부(" / " 구분, "없음" 포함). 생성/판정 불일치 관측용. */
    archetypeJudge?: string
    /** kinship 후보: 판정 콜이 센 공유 원형 개수(장르-정의적 제외). 판정 fit 동점 시 선별 tie-break. */
    sharedCountJudge?: number
    status:
      | 'shown'
      | 'surplus'
      | 'verify_failed'
      | 'duplicate'
      | 'diversity'
      | 'infra'
    reason?: VerifyFailReason
    /** 시간축 재분류(2026-08-16): LLM 카테고리(category)가 시드 연도와 방향이 틀려 옮긴 최종 카테고리 */
    reclassifiedTo?: Category
  }[]
  /** kinship 후보 풀 선별 요약 (lib/curator.ts selectKinshipByFit):
   * proposed(LLM 후보 수) → verified(검증+중복/다양성 통과) → shown(fit 상위 노출).
   * fitShown/fitSurplus는 노출/잉여 각각의 fit 목록 — "선별이 실제로 점수 차이를
   * 만들었나"(shown 평균 > surplus 평균)를 캘리브레이션 리포트가 본다. */
  kinshipPool?: {
    proposed: number
    /** kinship 후보 중 progression(로마숫자)을 적은 수 — dossier 장치가 있을 때 ≥2가 규칙(2026-08-16 ②) */
    withProgression?: number
    /** 이 큐레이션의 dossier에 화성 장치가 있었나(규칙 ②의 전제) */
    dossierDevice?: boolean
    /** weak_leap(같은 장르·시대)인데 판정 fit ≥6이라 peer/descendant/influence로 재귀속시켜 노출한 수(2026-08-16 B1) */
    rehomed?: number
    verified: number
    shown: number
    surplus: number
    /** 생성 콜의 자기신고 fit (노출/잉여) */
    fitShown: number[]
    fitSurplus: number[]
    /** 판정 콜(선별 1차 키). 후보가 노출 상한 이하라 선별할 게 없으면 필드 생략.
     * skipped=헤드룸 부족/abort, timeout/failed=콜 실패 → rank/fit 폴백.
     * fitJudge*는 status ok일 때만, null=판정이 "모르는 곡"이라 보류한 자리. */
    judge?: {
      /** not_needed = 검증 통과 kinship이 2곡 미만이라 순서를 정할 게 없음(2026-08-16부터
       * 기록 — 예전엔 필드 생략이라 "안 돌았다"와 "돌 필요 없었다"를 구분 못 했다).
       * 판정은 후보 ≥2면 돈다(예전엔 노출 상한 3 초과일 때만). */
      status: 'ok' | 'not_needed' | 'disabled' | 'skipped' | 'timeout' | 'failed'
      ms: number
      /** status ok: 후보 중 판정을 돌려받은 비율(0.6 미만이면 판정 전체 폐기 → failed) */
      coverage?: number
      fitJudgeShown?: (number | null)[]
      fitJudgeSurplus?: (number | null)[]
    }
  }
  /** 계보 카테고리(influence/peer/descendant) 풀 → 노출 선별 요약(2026-08-16 전 카테고리 판정).
   * 같은 판정 콜이 계보 적합도로 채점하고 카테고리 상한(3/3/2)까지만 노출한다. fitJudge* null=미판정/모름. */
  lineagePool?: Record<
    'influence' | 'peer' | 'descendant',
    { verified: number; shown: number; surplus: number; fitJudgeShown: (number | null)[]; fitJudgeSurplus: (number | null)[] }
  >
  /** 1차 생성 콜이 명명한 시드 원형(그루브 원형/보컬 발성 모드/화성 장치/구조적
   * 사건/텍스처). kinship 후보는 이 중 하나를 공유해야 한다(프롬프트 4항, 2026-08-15).
   * 원형 명명 품질(아무 곡에나 붙는 말인지)은 scripts/bench-archetype.ts로 본다. */
  seedArchetypes?: string[]
  /** 시드 dossier(lib/dossier.ts, SEED_DOSSIER!=0일 때만 존재): 웹 검색으로 모은
   * 코드/키/로마숫자·장치(harmony.ts 계산)와 외부 사실 수, 평론 비교곡, 출처.
   * status ok 외(empty/timeout/failed)는 dossier 없이 진행된 큐레이션. */
  dossier?: {
    status: 'ok' | 'empty' | 'timeout' | 'failed'
    ms: number
    searches: number
    cached: boolean
    chords: {
      raw: string
      key: string | null
      roman: string | null
      device: string | null
      confidence: 'high' | 'medium' | 'low' | null
    } | null
    /** 템포/박자(코드 사이트가 같이 적은 경우만, 2026-08-16~) */
    tempo?: { bpm: number | null; meter: string | null; feel: string | null } | null
    facts: number
    /** 외부 사실 본문(≤4, 200자 캡) — 벤치의 누출 산출용(정답명이 프롬프트에 있었나). */
    factTexts?: string[]
    similar: string[]
    /** 장치 대표곡 참고 목록(lib/harmony.ts DEVICE_EXEMPLARS)이 프롬프트에 들어갔는지 */
    sameDeviceSongs?: string[]
    sources: string[]
  }
  /** LLM 사용량(lib/usage.ts): 단계별 input/cacheRead/cacheWrite/output 토큰·검색 수 + 공시 단가 기준
   * 추정 비용(estUsd, intent 콜 제외). 2026-08-16~ — "유료 호출을 켜면 1건에 얼마"를 실측으로 답하기 위함. */
  usage?: UsageLedgerEntries & { estUsd: number }
  /** 사용자 조향 입력(intent reference/focus_dimension) — 조향된 큐레이션을 사후 분리하기 위함. */
  steering?: {
    reference?: { artist?: string; track: string; note?: string }
    focus?: LinkDimension
  }
  /** 단계별 소요(ms) — [curate] TOTAL 로그와 같은 재료.
   * verify는 verifyAndFilter 총합(1차 검증+보충 Sonnet+보충 검증 포함 —
   * 하위호환 유지). 아래 optional 3종이 그 내부를 분해한다: "보충 왕복이
   * 주범"류 인과를 단정하려면 이 분리가 필요(1차 배치 판독에서 확인). */
  timings: {
    seed: number
    ctx: number
    sonnet: number
    verify: number
    verifyFirst?: number
    supplementSonnet?: number
    supplementVerify?: number
    /** dossier(ctx와 병렬 — ctx에 포함된 시간)와 판정 콜(verify에 포함) 분해 */
    dossier?: number
    judge?: number
  }
}

export type PipelineStats = PipelineStatsV1
