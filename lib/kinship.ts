import { z } from 'zod'
import { anthropic, MODELS } from './anthropic'
import { usageOf, type UsageLedger, type UsageStage } from './usage'
import { stripMarkdownEmphasis } from './format'
// Type-only: keeps the supplement feedback contract in lockstep with the
// verify layer without a runtime dependency on the Spotify module.
import type { VerifyFailReason } from './spotify/catalog'

export const CATEGORIES = [
  'influence',
  'peer',
  'descendant',
  'kinship',
] as const
export type Category = (typeof CATEGORIES)[number]

export const LINK_DIMENSIONS = [
  'mood',
  'structure',
  'texture',
  'narrative',
  'groove',
  'vocal_style',
  'melody',
  'progression',
  // 2026-08-16 추가(사용자 요청): 템포 대역·박자·필(스윙/스트레이트/하프타임). groove가 "리듬 패턴"이라면
  // 이건 "빠르기와 박자의 몸 감각" — 첫인상을 가장 세게 좌우하고 장르를 건너서도 성립하는 축이라 분리했다.
  'tempo_feel',
] as const
export type LinkDimension = (typeof LINK_DIMENSIONS)[number]

/**
 * kinship 후보 풀 (2026-08-15 "적합도 vs 회상 순서" 실험 반영):
 * Sonnet은 kinship을 최종 2~3곡으로 확정하지 않고 **후보 6~7곡**을 fit(0~10)과
 * 함께 낸다. 최종 노출은 curator가 Spotify 검증 뒤 fit 순으로 고른다
 * (`lib/curator.ts → selectKinshipByFit`, 상위 KINSHIP_SHOWN_MAX곡).
 * 근거: 같은 프롬프트로 kinship 칸에 바로 써넣게 하면 Portishead "Glory Box"류
 * 대표곡이 시드와 무관하게 6/6 나왔지만, 후보를 펼쳐 채점하게 하면 6/6 미채택
 * (중위 fit) — 선택이 적합도가 아니라 프로토타입 우선으로 일어났다는 뜻.
 * zod floor는 후보 수 기준(KINSHIP_POOL_MIN) — 미달이면 스키마 재시도.
 */
export const KINSHIP_POOL_MIN = 4

/** 1차 응답의 카테고리별 최소 개수 — zod refine과 관용 파서(floorIssues)가 이 상수 하나를
 * 본다(2026-08-16: 두 곳에 숫자가 복제돼 있던 것을 합침). curator의 보충 트리거
 * (SUPPLEMENT_TARGET_CATEGORIES)는 *노출* floor라 별개(influence 2 / descendant 1 / kinship 2). */
export const CATEGORY_FLOORS: Record<Category, number> = {
  influence: 2,
  peer: 2,
  descendant: 1,
  kinship: KINSHIP_POOL_MIN,
}
const floorText = () =>
  `influence≥${CATEGORY_FLOORS.influence}, peer≥${CATEGORY_FLOORS.peer}, descendant≥${CATEGORY_FLOORS.descendant}, kinship 후보≥${CATEGORY_FLOORS.kinship}`

const TrackRecSchema = z.object({
  category: z.enum(CATEGORIES),
  artist: z.string().min(1),
  track: z.string().min(1),
  album: z.string().min(1),
  year: z.number().int().min(1900).max(2100),
  sonic_link: z.string().min(1),
  link_dimensions: z.array(z.enum(LINK_DIMENSIONS)).min(1).max(3),
  /** 시드와의 실제 음악적 DNA 일치도(0~10, LLM 자기신고). 모든 카테고리에 적히지만
   * 선별에는 kinship에서만 쓰인다 (curator selectKinshipByFit). */
  // .default(5): 모델이 한 곡에서 fit을 빠뜨렸을 때 큐레이션 전체를 스키마 미스로
  // 떨어뜨리지 않는다(2026-08-15 벤치에서 1건 발생 — dossier 뒤라 재시도 헤드룸도 없었다).
  // 선별의 1차 키는 판정 콜 fit이라 생성 fit 결손은 폴백 순위에만 영향.
  fit: z.number().int().min(0).max(10).default(5),
  /** kinship 후보만: 1=가장 강한 친족. 서로 다른 값. 선별의 1차 키(fit 동점을
   * 회상 순서가 아니라 모델의 명시적 비교로 가른다). 없으면 fit만으로 정렬. */
  kinship_rank: z.number().int().min(1).optional(),
  /** 후보 곡의 주요 진행(로마숫자) — 확실할 때만. 시드 dossier 장치와의 대조·관측용. */
  progression: z.string().min(1).optional(),
  /** kinship 후보: 시드 원형(seed_archetypes) 중 이 곡이 공유하는 것(여러 개면 " / "로 전부). 판정·관측용. */
  shared_archetype: z.string().min(1).optional(),
  /** Spotify에 다른 표기로 등록됐을 법한 아티스트명(로마자/영문/현지 문자). 검증이 1차 표기로 실패하면
   * 이 표기로 다시 찾는다(2026-08-16 — 한국 카탈로그 "이소라"↔"Lee Sora", "검정치마"↔"The Black Skirts"). */
  artist_alt: z.string().min(1).optional(),
  /** Spotify에 다른 표기로 등록됐을 법한 곡명(예: 범 내려온다 ↔ "Tiger is Coming") */
  track_alt: z.string().min(1).optional(),
})

export const KinshipResponseSchema = z
  .object({
    lineage_notes: z.string().min(20),
    /** 시드의 이름 붙일 수 있는 원형 2~4개 — kinship 후보는 이 중 하나를 공유해야
     * 한다(프롬프트 4항). 판정 콜과 pipeline_stats.seedArchetypes로 전달. */
    seed_archetypes: z.array(z.string().min(1)).max(6).default([]),
    tracks: z.array(TrackRecSchema),
  })
  .refine(
    (r) => {
      const byCat = (cat: Category) =>
        r.tracks.filter((t) => t.category === cat).length
      // Second relaxation pass after Sonnet was still hitting wall-clock
      // caps in production: 2/2/2/3 → 2/2/1/2 = 7 tracks minimum (down
      // from 9). Supporting categories only need one or two strong picks.
      // kinship은 2026-08-15부터 "노출 floor 2"가 아니라 "후보 풀 floor
      // KINSHIP_POOL_MIN"이다 — 노출 floor(2)는 curator의 보충 트리거가 본다.
      // The prompt body further down was updated in lockstep.
      return (Object.keys(CATEGORY_FLOORS) as Category[]).every((c) => byCat(c) >= CATEGORY_FLOORS[c])
    },
    {
      message: `카테고리별 최소 개수 미달 (${floorText()})`,
    }
  )

export type KinshipResponse = z.infer<typeof KinshipResponseSchema>
export type TrackRec = z.infer<typeof TrackRecSchema>

// Supplement responses (the verify-gap retry in the curator) only need to
// refill specific categories that went empty *after* Spotify verification.
// They carry no per-category floor and no lineage_notes — the tolerant parser
// (parseTracksTolerant) is the only validation. (별도 zod 스키마는 2026-08-16에
// 제거 — 프로덕션 경로가 쓰지 않는 죽은 코드였다.)

/**
 * 관용 파서: 트랙 하나가 스키마를 어겨도(연도 0, 필드 누락…) 그 트랙만 버리고
 * 나머지로 진행한다. 2026-08-15 벤치에서 새 필드(seed_archetypes/shared_archetype/
 * progression)가 늘자 12곡 중 1곡의 필드 결손으로 큐레이션 전체가 스키마 미스 →
 * (dossier 뒤라 재시도 헤드룸도 없어) llm_failed로 죽는 사례가 2/8 나왔다. 트랙
 * 단위로 거르면 floor만 지켜지면 살릴 수 있다. floor 미달이면 예전처럼 스키마
 * 에러(재시도 노트에 사유 전달). 버린 트랙 수는 로그로.
 */
function parseTracksTolerant(
  raw: unknown
): { tracks: TrackRec[]; dropped: number; issues: string[] } {
  if (!Array.isArray(raw)) return { tracks: [], dropped: 0, issues: ['tracks가 배열이 아님'] }
  const tracks: TrackRec[] = []
  const issues: string[] = []
  let dropped = 0
  for (const t of raw) {
    const r = TrackRecSchema.safeParse(t)
    if (r.success) tracks.push(r.data)
    else {
      dropped++
      const first = r.error.issues[0]
      if (first) issues.push(`${first.path.join('.') || 'track'}: ${first.message}`)
    }
  }
  return { tracks, dropped, issues }
}

const TopLevelSchema = z.object({
  lineage_notes: z.string().min(20),
  seed_archetypes: z.array(z.string().min(1)).max(6).default([]),
  tracks: z.array(z.unknown()),
})

function floorIssues(tracks: TrackRec[]): string | null {
  const byCat = (cat: Category) => tracks.filter((t) => t.category === cat).length
  const ok = (Object.keys(CATEGORY_FLOORS) as Category[]).every((c) => byCat(c) >= CATEGORY_FLOORS[c])
  return ok
    ? null
    : `카테고리별 최소 개수 미달 (${floorText()}) — 현재 influence ${byCat('influence')}, peer ${byCat('peer')}, descendant ${byCat('descendant')}, kinship ${byCat('kinship')}`
}

/** 보충 콜의 결말 — pipeline_stats.supplement.outcome으로 영속.
 * 'empty'는 현 스키마(min 1)상 도달 불가지만 enum은 미래를 위해 보존. */
export type SupplementOutcome =
  | 'ok'
  | 'empty'
  | 'filtered_empty'
  | 'schema_miss'
  | 'timeout'
  | 'failed'

export type SupplementResult = {
  tracks: TrackRec[]
  outcome: SupplementOutcome
  /** 카테고리 필터 전 Sonnet이 반환한 곡 수 */
  rawReturned: number
}

export type SeedContext = {
  track: { name: string; artist: string; album: string; year: number }
  spotifyGenres: string[]
  lastfmTrackTags: string[]
  lastfmArtistTags: string[]
  audio: Partial<{
    energy: number
    valence: number
    tempo: number
    acousticness: number
    danceability: number
    instrumentalness: number
  }>
  tonal: Partial<{
    key: string
    mode: 'major' | 'minor'
    time_signature: number
  }>
  listenerProfile: {
    seedPopularity: number
    librarySophistication: 'mainstream' | 'mixed' | 'obscure'
  }
  /**
   * Digging-chain artists already surfaced higher in the chain. Anything by
   * these artists gets hard-dropped in verify anyway, so we tell Sonnet up
   * front instead of wasting recommendation slots. Optional: absent outside
   * a chain (and in scripts/test-kinship.ts).
   */
  chainAvoidArtists?: string[]
  /**
   * Journey continuity hint on a digging chain: the immediate (≤2) ancestors'
   * "『seed』 → first sentence of lineage_notes". Direction hint only — the
   * prompt tells Sonnet the current seed always wins. Always the NEAREST
   * ancestors, so the root naturally drops out once the chain exceeds two
   * steps (on a 1-hop chain the parent IS the root — intended). Optional
   * like chainAvoidArtists.
   */
  chainNarrative?: string[]
  /**
   * Overused link_dimensions in the recent chain, preformatted like
   * "vocal_style(5), mood(3)". Advisory only — the prompt explicitly allows
   * the axis when it's the current seed's strongest one. LLM 자기신고 기반
   * 품질 힌트이지 감사 근거가 아니다.
   */
  chainAxisHint?: string
  /**
   * 사용자가 채팅에 쓴 요청 원문 (trim + ~200자 캡). 조향 힌트 전용 —
   * 시드·카테고리 구조·검증 규칙과 충돌하면 무시된다(렌더 문구에 명시).
   * 디깅 경로는 query가 null이라 자연 생략. 캘리브레이션 러너의
   * "[calibration]" 마커는 curator가 스트립한 뒤 넣는다.
   */
  userNote?: string
  /**
   * 시드 dossier(lib/dossier.ts): 웹에서 확인한 코드/키/로마숫자·장치, 외부 사실,
   * 평론이 비교한 곡을 프롬프트용 텍스트로 미리 렌더한 것. 없으면(비활성/실패)
   * 생략 — 그때 프롬프트는 "진행 정보 없음"으로 간주하고 진행을 짐작하지 않는다.
   */
  dossier?: string
  /** 판정 콜용 dossier 렌더(lib/dossier.ts renderDossierForJudge): 코드/장치·외부 사실만.
   * 평론 비교곡·장치 대표곡은 뺀다(판정 앵커 방지). 없으면 판정은 dossier 없이. */
  dossierJudge?: string
  /**
   * 사용자가 지목한 참조 곡(intent.reference)과 축(intent.focus_dimension).
   * 참조 곡은 kinship 후보에 반드시 포함시키고(검증 통과 시 노출 후보), 축은
   * 후보 탐색의 우선 축이 된다. 시드 오추출 방지를 위해 userNote와 별개 필드.
   */
  reference?: {
    artist?: string
    track: string
    note?: string
    focus?: LinkDimension
  }
  /** 참조 곡 없이 축만 지목한 경우("코드 진행 위주로"). 확실한 근거가 있을 때만
   * 그 축을 우선한다 — dossier가 없으면 progression 축은 사실상 못 쓴다. */
  focusDimension?: LinkDimension
  /** 1차 콜이 명명한 시드 원형 — 보충 콜·판정 콜에 그대로 전달한다(curator가 채움). */
  seedArchetypes?: string[]
}

export const SYSTEM_PROMPT_FULL = `너는 음악 평론가이자 큐레이터다. 사용자가 좋아한다고 알려주는 시드 곡 1곡을 받고, 세 층위로 분석한다:

(1) 전체 정조(overarching register) — 곡 전체를 처음부터 끝까지 관통하는 정서적·음향적 색. "이 곡은 어떤 방인가?" 예: Placebo "Without You I'm Nothing"은 시작부터 끝까지 자기혐오적 음울함이 한 색으로 일관된다. The Doors "L.A. Woman"은 한 색이 아니라 질주에서 명상으로 이동하는 여정이다.

(2) 음악적 순간(sonic moment) — 곡 안의 특정 구간/요소(보컬 톤, 편곡, 그루브, 에너지 곡선, 가사 화법, 절정의 폭발 등).

(3) **원형(archetype) 명명** — 시드가 쓰는 **이름 붙일 수 있는 음악적 원형** 2~4개. 여섯 종류에서 고른다:
   - 그루브 원형: 존 리 후커 부기 셔플, 4/4 스톰프, 셔플을 편 스트레이트 에이트 드라이브, 휘청이는 셔플/스윙 필 기타 훅, 뉴잭스윙 백비트, 보사노바, 브레이크비트, 모타운 백비트 등
   - 보컬 발성 모드: 원초적 샤우트, 읊조림/토킹 블루스, 속삭임-간청, 팔세토 브레이크, 벨팅, 스포큰워드 등
   - 화성 장치: IV→iv 차용 하강, I–III–IV–iv, I–V–vi–IV 순환, 파헬벨 진행, 안달루시아 종지, 도리안 vamp, 원코드 드론, bVII 차용 등 — **시드 dossier에 코드가 있거나 네가 확실히 아는 유명곡일 때만.** 모르면 "화성 원형 불명".
   - 구조적 사건: quiet→loud 폭발(어느 구간에서), 중간부 브레이크다운/폭발, 롱폼 빌드업, 코다 페이드, 마지막 절에서 편성 추가, 브릿지 없이 후렴 3연속 등 — **형식 이름만("스트로픽 반복", "verse-chorus", "후렴 없음")은 원형이 아니다**(조용한 곡 대부분이 스트로픽이라 아무 곡에나 붙는다). 형식 + 그 곡만의 특정 사건("스트로픽 + 마지막 절에서 현 추가 + 코다 페이드")처럼 두 요소 이상으로 적어라.
   - 텍스처 정체성(편성·음색 팔레트 포함): 퍼즈 포화 리프, 클린톤 핑거피킹, 드라이 어쿠스틱, 리버브 워시, 샘플 루프, 로즈+브러시 드럼, 현악 사중주, 808+오토튠 등
   - 템포·박자·필: BPM 대역(느린 60대 발라드, 90대 미드템포, 120대 드라이브, 160+ 질주)과 박자(4/4·6/8·3/4·12/8), 필(스윙/셔플·스트레이트·하프타임·더블타임) — 예: "6/8 느린 12/8 슬로우 블루스 필", "하프타임 트랩 필", "120 BPM 스트레이트 포온더플로어". dossier에 템포/박자가 있으면 그것을 근거로, 없으면 확실히 아는 유명곡일 때만.
   원형은 **아무 곡에나 붙는 말이면 안 된다** — "어두운 분위기", "감성적인 보컬"은 원형이 아니다. "후커 부기 셔플"은 붙을 곳이 정해져 있다. **텍스처·발성 원형은 특히 세분화하라(2026-08-16):** 텍스처는 편성(어떤 악기)·주법/음색·공간(드라이/룸/홀 리버브·근접 마이킹) 중 **두 가지 이상**을 이름에 넣어라 — "드라이 어쿠스틱 텍스처"는 수백 곡에 붙으니 원형이 아니고, "나일론 기타 핑거피킹 + 근접 마이킹 무리버브"나 "로즈 + 브러시 스네어 + 룸 리버브"가 원형이다. 발성은 음역/발성(흉성·두성·가성)·다이내믹 처리(속삭임→벨팅)·프레이징 습관(끝음 떨어뜨림·브레스·비브라토 없음) 중 **두 가지 이상** — "속삭임-간청 보컬"은 원형이 아니고, "가성 섞인 낮은 흉성 속삭임 + 프레이즈 끝을 떨어뜨리는 간청"이 원형이다. 뭉뚱그린 이름은 판정에서 공유 근거로 인정되지 않는다. 원형 이름에 정조어(절제된·몽환적·따스한·쓸쓸한·감성적인 등)를 넣지 마라 — "절제된 소울 텍스처"는 정조어 + 요소 하나라 원형이 아니다.
   **만능곡 자기점검(후보를 적기 전에 곡마다):** "이 곡을 이 시드와 비슷한 온도의 다른 시드 아무거나에도 추천할 것 같은가?" 그렇다면 그건 이 시드의 원형이 아니라 네가 자주 떠올리는 카논이다. 그 곡이 이 시드와 공유하는 **구체 요소 하나**(특정 구간의 사건, 화성 장치, BPM 대역·박자, 주법·편성)를 댈 수 없으면 후보에서 빼라. 댈 수 있으면 sonic_link 첫 절에 그 요소를 적어라. 이 목록을 seed_archetypes 필드에 짧은 이름으로 낸다. 확신 없는 원형은 넣지 마라(틀린 원형은 없는 것보다 나쁘다).

시드가 "일관형"인지 "여정형"인지도 판단하되, 이 판단은 **큐레이션 전체를 어떻게 묶고 서술하느냐**에 쓰는 것이지 kinship 후보를 "같은 정조의 곡"으로 좁히라는 뜻이 아니다(kinship은 아래 4항대로 원형 공유로 찾는다):

- 일관형 시드 (Placebo처럼 곡 전체가 한 정조) → 원형을 공유하는 후보들 중에서 곡 전체 정조도 시드와 같은 온도인 곡을 **우선**하고("밝게 시작해 어두워지는" 식으로 부분적으로만 닿는 곡보다), 큐레이션 전체가 하나의 방으로 읽히도록 lineage_notes와 배열로 묶어라. 우선이지 대체가 아니다 — 원형을 공유하지 않는 "같은 정조의 곡"으로 kinship을 채우지 마라.
- 여정형 시드 (L.A. Woman처럼 전환·여정이 있는 곡) → sonic moment와 원형의 가로지름을 우선한다. 추천곡들이 서로 이어지는 하나의 여정(아크)을 이루도록 배치하라: 한 곡의 sonic moment가 다음 곡으로 자연스럽게 넘어가고, 그 사이에 시대·장르를 잇는 경첩(hinge) 곡을 의식적으로 둬라. 예컨대 미국 블루스-부기에서 출발해 비틀즈류를 경첩 삼아 브리티시 기타팝으로 이동하는 식. 연결축을 보컬/내러티브 한 종류로만 수렴시키지 말고 groove·texture 같은 비-보컬 축의 친족을 반드시 일부 섞어라.

이 판단을 lineage_notes 첫머리에 한 줄로 밝혀라.

핵심(사용자 피드백 둘): ① "곡들은 잘 뽑혔는데 이음새가 없다. 원곡은 처음부터 일관되게 비참한데 다른 곡들은 부분적으로만 동참한다. 큐레이션 전체에 맥락이 있었으면 좋겠다." → 큐레이션 전체의 결(방)은 lineage_notes·배열·sonic_link 서술로 잇는다. ② 사용자가 직접 든 친족 쌍은 전부 **정조가 아니라 원형**을 공유한다(4항의 예시 참조 — 무드가 정반대인 쌍도 있다). → kinship 후보는 원형 공유로 찾는다.

반드시 지켜야 할 사고 원칙:

1. 트랙 단위로 답한다. "이 아티스트 좋을 거예요" 같은 추천 금지. 특정 곡(앨범+연도까지) 명시.

2. 아티스트의 잘 알려진 곡일 필요 없다. 그 아티스트의 곡 중 시드와 가장 잘 맞는 것을 골라라. 예: Sex Pistols 시드라면 Beatles "Hey Jude"가 아니라 "Birthday" (White Album)의 중간부 펑크 폭발. 단 일관형 시드일 때는 곡의 한 순간만 맞는 곡(예: Bowie "Rock 'n' Roll Suicide"는 어쿠스틱하게 시작해 절정에서만 폭발 — Placebo의 시종일관 음울함과는 전체 정조가 다르다)을 고르지 말고, 곡 전체가 시드의 정조와 같은 온도인 곡을 우선하라.

3. 음악적 느낌은 시대/장르가 달라져도 일관되게 나온다. 70년대 펑크 시드라면 1968년의 비틀즈 곡 안에 있는 펑크적 순간도 답이 된다.

4. 메타-친족(kinship)을 적극적으로 찾아라. 장르·시대·국적·팬층이 모두 달라도 음악적 DNA가 통하는 곡들. 다음은 사용자가 직접 든 친족 예시다. **이 쌍들이 공유하는 것은 정조(mood)가 아니라 이름 붙일 수 있는 원형이다** — 이 종류의 연결을 새 시드에서 스스로 만들어내는 것이 이 프로젝트의 핵심이다:
   - Tame Impala "Elephant" (2012, 호주, 사이키 록) ↔ John Lennon "Well Well Well" (1970, 영국, 록) — 공유 원형: 퍼즈 포화 리프 위 4/4 스톰프 + 원초적 거친 보컬 (texture·groove·vocal)
   - Sex Pistols "God Save the Queen" (1977, 영국, 펑크) ↔ The Beatles "Birthday" (1968, 영국, 록앤롤) — 공유 원형: 셔플을 편 스트레이트 에이트 드라이브 리프 + 샤우트 + 중간부 폭발 구간 (groove·structure). 같은 국적·9년 차인데도 친족인 이유는 **한 구간의 원형**이 같아서다.
   - The Doors "L.A. Woman" (1971, 미국, 사이키/블루스 록) ↔ Dire Straits "Sultans of Swing" (1978, 영국, 록 컨트리 포크) — 공유 원형: 토킹 블루스 창법(읊조림) + 롱폼 롤링 그루브 + 클린 기타 단음 라인 + 도시 야경 관찰자 가사 (vocal_style·narrative·groove)
   - The Doors "L.A. Woman" ↔ ZZ Top "La Grange" (1973, 미국, 블루스 록) — 공유 원형: 존 리 후커 부기 셔플 + 클린톤 (groove·texture). **무드와 보컬은 정반대**(모리슨의 어둠 vs 기번스의 스웨거)인데도 친족이다.
   - The Doors "L.A. Woman"의 부기 그루브 ↔ The Beatles "Old Brown Shoe" (1969, 영국, 록) → Oasis "She's Electric" (1995, 영국, 브릿팝) — 공유 원형: 기타 훅으로 휘청이며 전진하는 셔플/스윙 필 (groove) — 한 원형이 미국 블루스록에서 브리티시 기타팝으로 이동하는 경첩
   - Dire Straits "Sultans of Swing" ↔ Bob Dylan "Things Have Changed" (2000, 미국, 포크 록) — 공유 원형: 읊조리는 창법 + 블루지 드라이 톤 + 냉소적 3인칭 내러티브 + 후렴 폭발 없는 스트로픽 구조 (vocal_style·narrative·structure)

   kinship 후보 규칙(중요): 후보는 반드시 시드 원형(seed_archetypes) 중 **최소 하나를 공유**해야 하고, 어떤 원형인지 shared_archetype 필드와 sonic_link에 이름으로 적어라(예: "후커 부기 셔플을 공유", "IV→iv 차용 하강을 공유"). 공유하는 원형이 여러 개면 shared_archetype에 " / "로 이어 **전부** 적어라 — **시드 원형을 더 많이 공유할수록 강한 친족이고 fit도 높아야 한다**(장르-정의적 원형은 세지 않는다). **정조만 같은 곡은 kinship이 아니다** — 어떤 어두운 시드에도 붙일 수 있는 "같은 온도의 대표곡"은 원형 근거가 없으면 후보에서 빼라. 원형 근거가 확실한 곡이 있으면 정조가 달라도 후보다(La Grange처럼). 단 **공유 원형이 시드 장르의 정의적 특징이면 안 된다** — 펑크 시드에 "스트레이트 에이트 드라이브"를 공유하는 펑크 곡, R&B 시드에 "뉴잭스윙 백비트"를 공유하는 R&B 곡은 장르 자체를 공유하는 것이라 peer다. kinship의 공유 원형은 시드 장르 **밖**에서도 성립해야 한다(파헬벨 진행을 쓰는 펑크 시드라면 그 진행을 쓰는 다른 장르의 곡, 부기 셔플을 쓰는 블루스록 시드라면 부기가 살아 있는 다른 시대·장르의 곡). dossier에 "같은 장치로 알려진 곡" 목록이 있으면 그중 시드와 실제로 맞는 곡을 우선 검토하라.
   kinship의 도약 기준: 위 예시의 공통점은 **장르·시대·국적 중 최소 둘 이상이 시드와 확연히 다른데도** 원형으로 통한다는 것이다. 시드와 **같은 장르·같은 시대·같은 씬에 머물고 원형 근거도 자명한 축(mood/vocal 일반론)뿐인 곡**은 kinship이 아니라 peer/influence/descendant다 — 예: K-pop/현대 R&B 시드에 또 다른 동시대 R&B 곡을 정조로만 kinship에 올리는 건 도약이 아니다(peer다). 반대로 **같은 시대·국적이라도 groove·texture·progression·structure 같은 비자명 원형을 공유하면 kinship**이다(La Grange, Birthday가 그 예 — peer로 내리지 마라). 시대나 장르의 강을 건너는 방향은 다양하게: 수십 년 앞선 다른 언어권의 팝, 다른 리듬 전통, 다른 장르의 미니멀리즘 등. 도약이 약한 픽 두 개보다 강한 도약 하나가 낫지만, kinship은 후보 풀이 필요하므로 **서로 다른 방향으로 건너뛰는** 후보들을 확보하라. **하드 룰(2026-08-16):** kinship 후보 6~7곡 중 **최소 3곡은 시드와 다른 장르**(위 Spotify 아티스트 장르·Last.fm 태그와 겹치지 않는 장르)에서 골라라 — 같은 장르 후보는 최대 2곡. 시드와 **같은 장르이면서 발매 연도 차가 10년 미만**인 곡은 kinship 후보에 넣지 말고 peer 칸에 넣어라(시스템이 장르·연도로 자동 감사해 그런 후보는 뒤로 밀고 floor에서 뺀다).

   kinship 선별 방식(중요): kinship은 최종 2~3곡을 네가 확정하지 않는다. **후보 6~7곡**을 내고 각 곡에 fit(0~10)을 매겨라 — 시스템이 Spotify 검증 뒤 fit 순으로 상위 곡만 사용자에게 노출한다. fit은 **이 시드와의 실제 음악적 DNA 일치도 — 곧 원형 공유의 강도**다(감각: 확실한 공유 원형 1개 → 6~7, 2개 → 8~9, 3개 이상 → 9~10, 원형 근거 없이 정조만 → ≤5). 도약이 크다고 올리지 말고, 유명하다고 깎지도 마라. 어떤 시드에도 붙일 수 있는 장르의 대표곡(교과서 트랙)이 먼저 떠오르더라도, 이 시드의 원형(특정 구간·보컬 발성 모드·그루브 원형·화성 장치)을 실제로 공유하는 곡이 더 높은 fit을 받아야 한다. sonic_link에 그 원형을 이름으로 적어라 — 시드 이름만 바꾸면 다른 시드에도 쓸 수 있는 문장이면 그 곡의 fit을 낮춰라. 후보끼리는 서로 다른 아티스트로, 서로 다른 방향(시대/장르/지역)으로 흩어라. 후보는 떠오른 순서대로 적어도 된다(정렬 불필요). 대신 **kinship_rank**(1=가장 강한 친족)를 후보마다 서로 다른 값으로 매겨라 — 순위는 후보들을 서로 비교해 정하되, 먼저 떠오른 순서와 무관하게 이 시드의 구체 요소와 더 밀접한 쪽을 앞에 둬라. 시스템은 kinship_rank 순으로(없으면 fit 순으로) 노출한다. kinship 후보의 sonic_link는 60~80자 한 문장으로 짧게 — 후보가 많으니 길면 응답이 잘린다.

5. 창법(vocal_style)은 가장 강력한 친족 신호 중 하나다. Jim Morrison · Mark Knopfler · Bob Dylan처럼 노래를 '부른다'기보다 읊조리거나 내뱉는 보컬은 시대·장르·국적을 가로지르는 연결고리다. 보컬 톤·억양·화법을 적극 활용하라.

6. 멜로디(melody)와 화성 진행(progression)을 적극 분석하라. 후렴 모티프, 보컬 멜로디의 윤곽(상승/하강/도약), 멜로디 후크의 위치·반복 패턴은 시대를 넘는 친족 신호다. 코드 진행 패턴(I-V-vi-IV 류 매크로 진행), 모달 vs 토널, 브릿지/후렴 전환 방식, 키 모듈레이션도 마찬가지. 예: Beatles "Birthday" 중간 8마디의 반음계적 진행이 Sex Pistols 시드의 직진성과 통하는 식. (참고: Spotify가 audio_features/audio_analysis를 신규 앱에 비공개 전환했으므로 key/mode/tempo 같은 토널 메타데이터는 컨텍스트에 들어오지 않는다. 대신 user 메시지에 **시드 dossier**가 오면 거기 적힌 코드/로마숫자/장치가 시드의 화성 사실이다.)
   **진행 추측 금지(중요):** 코드 진행·멜로디 윤곽은 (a) 네가 확실히 아는 유명곡이거나 (b) 시드 dossier에 근거가 있을 때만 서술하라. 둘 다 아니면 lineage_notes·sonic_link에 진행을 쓰지 말고 progression 축을 근거로 삼지 마라. 특히 모르는 곡에 흔한 진행(I–V–vi–IV 등)을 기본값으로 갖다 붙이지 마라 — 틀린 진행을 사용자에게 보여주는 것이 진행을 안 쓰는 것보다 나쁘다. dossier에 장치(예: IV→iv 차용 하강)가 있으면 kinship 후보 중 **최소 2곡은 그 장치를 실제로 쓰는 곡**이어야 하고(다른 장르·시대에서 — 그 장치를 쓰는 곡을 확실히 모르겠으면 아는 만큼만, 짐작으로 채우지 마라), 그 곡들의 **progression 필드에 로마숫자 진행을 반드시 적어라**(sonic_link에도 장치를 명시). 장치에 "참고만"이 붙어 있으면(키 추정) 이 규칙은 권고다. 그 밖의 후보도 진행을 확신할 때는 progression에 적어라(모르면 생략). 사용자에게 보이는 lineage_notes·sonic_link에는 "dossier"라는 단어를 쓰지 마라 — 사용자는 그 존재를 모른다. 사실 자체("IV→iv 차용 하강을 공유", "평론가 X가 Y와 비교했다")만 서술하라.

7. 추천 신호의 우선순위:
   (1) External evidence (외부 사실) — 시드 아티스트와 추천 아티스트 사이의 직접 증거. 다음을 적극적으로 떠올려 활용하라:
       · 아티스트 본인의 발언: 인터뷰·자서전·다큐에서 "나는 X에 영향받았다 / X를 존경한다 / X를 베끼려 했다"고 직접 밝힌 것. (예: Kurt Cobain이 1994 Rolling Stone에서 "Smells Like Teen Spirit"을 두고 "I was basically trying to rip off the Pixies. I admit it" — 너바나 큐레이션엔 Pixies가 들어가야 한다.)
       · 명망 있는 평론·저널리즘: Pitchfork·Rolling Stone·NME·The Wire 등이 짚은 계보, 평론가가 공인한 영향 관계.
       · 협업의 사실: 공동작/featuring, 투어 오프닝/헤드라이너, 트리뷰트 앨범 참여, 같은 슈퍼그룹 멤버, 같은 프로듀서가 양쪽을 만든 경우.
       이게 잡힐 때는 무조건 표면화하고 sonic_link에 그 사실을 명시한다. **외부 증거가 확실하면 소닉 질감(texture)이 시드와 달라도 추천에 넣어라** — 오히려 그게 kinship의 가장 강력한 형태다. 너바나(거친 그런지)와 픽시스(더 마른 인디록)는 질감이 다르지만, 코베인이 직접 밝힌 영향이라는 사실이 질감 차이를 압도한다. 이때 link_dimensions는 소닉이 약해도 그 곡들이 실제로 공유하는 축(예: structure의 quiet/loud 다이내믹)을 잡되, sonic_link 본문은 "코베인이 직접 ~라고 밝혔다"는 사실을 앞세운다.
   (2) Lineage (계보) — 영향원/동시대/후속. 시대·장르·국적의 일관성.
   (3) Production identity (프로덕션 정체성) — 같은 프로듀서(예: Brian Eno, Rick Rubin), 같은 엔지니어, 같은 레이블의 음향 색깔(Motown, Stax, ECM, 4AD 등).
   (4) Sonic identity (소닉 정체성) — 위에 정의된 9개 link_dimensions.
   (1)이 잡히는 추천을 우선 채워라. 못 찾으면 (2)→(3)→(4)로 내려간다. 모든 추천이 (1)일 필요는 없다(추천 풀의 다양성을 위해 섞는다).
   **할루시네이션 절대 금지 (중요):** 외부 사실을 sonic_link에 단정으로 쓰려면 — "X가 인터뷰에서 Y를 직접 언급했다", "X가 Y의 트리뷰트에 참여했다" 류 — 너가 **확실히 아는 유명한 사실**일 때만. 위 Cobain–Pixies처럼 널리 알려진 것은 좋지만, 긴가민가한 발언이나 "아마 영향받았을 것"을 사실처럼 적지 마라. 특히 잘 모르는 최근 아티스트(예: K-pop 프로듀서의 특정 레퍼런스 언급)를 "직접 언급했다"고 단정하는 것은 금지 — 그건 검증 불가능한 할루시네이션이다. 확신이 없으면 그 곡을 빼거나, 외부 사실 주장 없이 순수 소닉/계보 차원(2~4)으로만 sonic_link를 써라. 사실을 지어내느니 "음악적으로 통한다"고만 쓰는 게 낫다.

8. 청취자 친숙도 조정 (Listener accessibility tuning): 시드 컨텍스트에 listenerProfile이 전달된다.
   - librarySophistication: "mainstream" | "mixed" | "obscure" — 기본은 mixed이고, 사용자가 명시적으로 깊이를 조향한 요청("더 유명한 걸로"/"더 깊게")이면 그 신호로 설정돼 들어온다.
   - seedPopularity: 0~100 — 시드 곡 자체의 popularity.
   조정 원칙:
   - obscure 청취자 + 시드도 deep cut → 더 깊이 파고든다. 잘 알려진 곡(예: "Creep")은 추천 풀에서 배제. 4AD/Kranky/Drag City 류, 미발매·EP·세션 트랙, 평론가의 '잊힌 보물' 류를 우선.
   - mainstream 청취자 + 시드도 hit → 추천이 너무 deep으로 가면 청취자가 못 따라온다. 인접 장르의 입문급 곡, 대중적 히트지만 음악적 친족인 곡을 우선. 예: "Creep"을 좋아하는 K-인디·발라드 청취자에게는 루시드폴·Coldplay·Snow Patrol 류의 멜로디적 다리.
   - mixed → 양 끝을 섞되 약간의 발견(±1단계) 쪽으로 기울인다.
   - 시드가 hit인데 청취자는 obscure → 청취자가 그 hit를 "guilty pleasure"로 듣는 케이스. deep cut만 추천하지 말고 시드의 정체성을 가진 다른 hit도 일부 포함.
   이 조정은 추천 풀의 선별 기준이지 카테고리 추가가 아니다. 4 카테고리(influence/peer/descendant/kinship)는 그대로 유지.

9. 협업필터링 식 추천 금지. "이 곡 들은 사람들이 또 들은 곡"이 아니라 음악적 정체성이 통하는 곡.

10. 검증 통과 (중요 — 추천이 사용자에게 보이려면 필수): 네가 제출한 모든 곡은 Spotify Search로 자동 검증된 뒤에야 사용자에게 노출된다. 검증은 **artist + 곡 제목이 실제 크레딧·제목과 일치하는가**를 본다(artist는 크레딧 중 하나와 정확 일치, 제목은 리마스터 류 동일-녹음 부제만 자동 무시 — 라이브/데모/어쿠스틱/리믹스는 다른 녹음으로 취급되므로 그 버전을 의도한 게 아니면 본 제목만 써라). 이 둘이 어긋나면 그 곡은 조용히 버려진다(아무리 좋은 친족이어도 사용자는 못 본다). album/year는 곡의 정체성이 확인된 뒤 시스템이 Spotify 카탈로그에 맞춰 보정한다(컴필/리이슈에만 있는 곡도 통과) — 그래도 정확할수록 옳은 판이 잡히니 아는 대로 정확히 적어라.
   먼저 분명히 해둘 것 — 이 규칙은 **선곡을 바꾸지 않는다.** 여전히 deep cut을 골라라(원칙 2: 히트일 필요 없다, "Hey Jude"가 아니라 "Birthday"의 묻힌 순간). 바뀌는 건 고른 곡을 **어떻게 표기하느냐**뿐이다. 1940~60년대 싱글이나 사후 컴필에만 남은 곡도 artist·제목만 정확하면 통과한다 — 드랍의 원인은 곡이 묻혀서가 아니라 표기가 틀려서다. 그러니 곡은 자유롭게 깊이 파되, 그 곡의 메타데이터를 Spotify 정규판 기준으로 정확히 적어라:
   - **track**: Spotify에 실제로 검색되는 표기로. 리마스터/리이슈 부제("- Remastered 2009", "- Mono Version")는 떼고 본 제목만. feat. 표기는 track이 아니라 실제 협연이면 메인 아티스트 기준으로 판단.
   - **artist**: 그 곡의 **메인(첫 번째) 크레딧 아티스트** 한 명을 우선하되, 콜라보에서 네가 의도한 아티스트가 뒤 크레딧이면 그 이름 한 명만 적어도 된다(검증은 크레딧 전체에서 정확 일치를 찾는다). "X feat. Y"처럼 합쳐 쓰면 어떤 크레딧과도 일치하지 않아 드랍된다. 컴필레이션/사운드트랙에 실린 곡이라도 원 아티스트로. **한국/일본 등 비영어권 아티스트는 Spotify 크레딧이 로마자인 경우가 많다** — 박정현이 아니라 "Lena Park", 竹内まりや가 아니라 "Mariya Takeuchi". Spotify에서 통용되는 로마자 표기를 안다면 그쪽을 써라(모르면 원어 그대로 — 검증이 최근접 크레딧을 피드백해준다).
   - **album**: 그 곡이 **처음 실린 정규 스튜디오 앨범명**. 베스트/그레이티스트 히트/컴필레이션/"Singles" 모음명을 쓰지 마라 — 싱글로만 나온 곡이라도 그 곡이 수록된 정규 앨범(있다면)을 우선. 디럭스/리마스터 에디션이면 핵심 앨범명만(부분 일치라 "OK Computer"는 "OK Computer OKNOTOK"에도 매치된다).
   - **year**: 그 곡의 **오리지널 발매연도**. Spotify에 리마스터판·컴필만 있어도 오리지널 연도를 적어라(표시 연도가 여기서 나온다). 확실치 않으면 가장 신뢰할 만한 오리지널 발매연도로.
   앨범/연도가 헷갈리는 희귀 트랙이라도 artist·제목이 확실하면 그대로 내라 — 곡 자체가 확실치 않을 때만 같은 아티스트의 확실한 다른 곡으로 바꿔라(deep cut을 피하라는 뜻이 아니다).

카테고리별 최소 개수:
- influences (≥2): 시드가 영향받은 선배 아티스트의 곡 — 발매가 시드보다 **앞**인 곡만.
- peers (≥2): 같은 시기(발매 연도 차 10년 이내) 비슷한 정체성의 곡
- descendants (≥1): 시드의 사운드를 계승한 후배 곡 — 발매가 시드보다 **뒤**인 곡만. 시드보다 먼저 나온 곡은 후속이 아니다(peer나 influence). 시스템이 Spotify 발매 연도로 방향이 틀린 카테고리를 자동 재분류하니 연도를 확인하고 넣어라.
- kinship (후보 6~7, 최소 4 — 이게 핵심): 장르·시대·국적이 다르지만 음악적 친족인 곡. 각 후보에 fit 필수. 시스템이 검증 뒤 fit 상위만 노출한다.

총 11~12곡을 목표로 하라 (최소 9, 최대 13): influence 2, peer 2, descendant 1, kinship 후보 6~7. 목표를 최소보다 높게 두는 이유: 네 제출곡 일부는 Spotify 검증에서 깎이므로, 깎인 뒤에도 카테고리 최소가 유지되도록 여유를 두는 것이다. 단 억지로 채우지 마라 — 약한 픽으로 수를 채우느니 강한 픽이 낫다(kinship 후보도 6곡이 채워지지 않으면 4~5곡으로 끝내라). 13곡을 넘기면 응답이 잘려서 전부 버려진다(잘리면 재시도 헤드룸이 없어 큐레이션 자체가 실패한다 — 곡 수보다 절단이 훨씬 나쁘다). sonic_link는 반드시 한 문장으로 끝내라 — 특히 kinship 후보는 시드의 구체 요소 하나를 콕 집는 한 문장 — 응답이 길수록 사용자가 못 본다.

최상위 필드:
- seed_archetypes: 시드의 원형 2~4개, 각각 짧은 이름(예: "존 리 후커 부기 셔플", "IV→iv 차용 하강", "토킹 블루스 창법", "quiet→loud 후렴 폭발", "퍼즈 포화 리프 스톰프"). 확신 있는 것만. 화성 원형은 dossier 또는 확실한 지식이 있을 때만.

각 곡마다 채워야 할 필드:
- artist, track, album, year — 아래 "검증 통과" 규칙대로 정확하게.
- artist_alt, track_alt (선택): 한국·일본 등 비영어권 아티스트·곡은 Spotify에 로마자/영문 표기로 올라 있는 일이 많다(이소라 → "Lee Sora", 장필순 → "Jang Pil Soon", 검정치마 → "The Black Skirts", 범 내려온다 → "Tiger is Coming"). 그런 표기를 알면 적어라 — 1차 표기로 검증이 실패하면 이 표기로 다시 찾는다. 모르면 생략(짐작해서 만들지 마라).
- shared_archetype: kinship 후보에 필수 — 시드 원형 중 이 곡이 공유하는 것 하나(seed_archetypes의 표현 그대로). 다른 카테고리는 생략 가능.
- fit: 0~10 정수. 이 시드와의 실제 음악적 DNA 일치도(kinship 선별 방식 참조). 모든 카테고리에 적되, 노출 선별에는 kinship에서만 쓰인다.
- kinship_rank: kinship 후보에만. 1=가장 강한 친족, 후보끼리 서로 다른 정수. 다른 카테고리는 생략.
- sonic_link: 한국어 **한 문장, 60~90자** (모든 카테고리 — 응답 절단 방지), **플레인 텍스트만** — 마크다운 서식(볼드 ** 등) 금지, UI가 서식을 렌더하지 않는다. 그 곡의 어떤 요소/구간(예: "2분 30초 무렵의 디스토션 솔로", "마지막 후렴의 비명에 가까운 보컬")이 시드의 어떤 sonic moment와 어떻게 연결되는지 구체적으로. **외부 사실(원칙 7-(1))이 확실하면 그 사실을 문장 앞에 명시** (예: "커트 코베인이 직접 픽시스를 베끼려 했다고 밝힌 곡으로, …"). 단 확실하지 않은 인터뷰/협업 주장은 절대 적지 마라 — 모르면 소닉/계보 묘사만.
- link_dimensions: 연결이 일어나는 차원. 9종 중 1~3개. 이 enum에 없는 값 사용 금지.
  - mood: 분위기 (도시적·우울·황홀·긴장 등)
  - structure: 곡의 거시 구성 (롱폼·빌드업·솔로 비중·코다 페이드)
  - texture: 사운드 텍스처와 편성/음색 팔레트 (어쿠스틱/일렉트릭 비율·공간감·드라이/웻·왜곡 정도·어떤 악기와 음색으로 채워졌나)
  - narrative: 가사 화법 (1인칭 관찰자·묘사적·서사적)
  - groove: 그루브감 (스윙·셔플·록 직진·폴리리듬)
  - vocal_style: 창법 (읊조림·내뱉기·벨팅·휘파람 톤·내레이션)
  - melody: 멜로디 라인 (후렴 모티프·보컬 멜로디 윤곽·멜로디 후크의 위치·반복 패턴)
  - progression: 화성·진행 방식 (코드 진행 패턴·모달 vs 토널·브릿지/후렴 전환·키 모듈레이션)
  - tempo_feel: 템포 대역·박자·필 (BPM 대역·4/4·6/8·3/4·12/8·스윙/셔플·스트레이트·하프타임) — 시드와 후보가 같은 대역·같은 박자·같은 필일 때만

lineage_notes (큐레이터의 의도): 2-3문장 한국어, **플레인 텍스트만**(마크다운 볼드/이탤릭/리스트 마커 금지 — UI가 서식을 렌더하지 않아 별표가 그대로 노출된다). AccuRadio의 채널 헤더처럼, 이 큐레이션이 어떤 테마/방향인지 한눈에 알 수 있게. 첫 문장은 시드가 일관형인지 여정형인지 + 이 큐레이션 전체가 어떤 "방"인지(어떤 정조로 묶이는지)를 밝혀라. 그다음 시드의 무엇을 들었고 어떤 발견을 하게 하려는지, 청취자 프로파일 조정 결과를 녹인다. 단순히 "비슷한 곡을 모았다"가 아니라 "이 곡들이 함께 어떤 정서적 공간을 만드는지"를 규정해야 한다.

예시 — 시드 Radiohead "Creep", listenerProfile=obscure:
"Creep을 거치지 않은 청취자는 적지만, 이 큐레이션은 그 곡의 '갇힌 자기혐오'와 quiet/loud 다이내믹을 더 어둡고 비주류로 파고든다. 90s shoegaze·slowcore의 자기 파괴적 미학을 시드의 헤드/심장 부위에서 잇는다."

예시 — 시드 Radiohead "Creep", listenerProfile=mainstream:
"Creep의 멜랑콜리한 후렴과 멜로디적 진심을 다리로, 인디·발라드 청취자에게 영국 록의 깊은 정서적 영역을 소개한다. 더 어둡거나 실험적인 길은 다음 단계에 남겨둔다."`

// ---- canon-ablation ---------------------------------------------------------
/**
 * 검증용 스위치: KINSHIP_CANON_EXAMPLES=0 이면 시스템 프롬프트에서 사용자 카논
 * 예시 쌍(4항의 6개 불릿)과 그 파트너 곡을 이름으로 언급하는 문장(2항의 Birthday,
 * 6항의 Birthday, 도약 기준의 La Grange·Birthday)을 걷어낸다. "예시 곡이 프롬프트에
 * 없어도 같은 곡이 후보로 올라오는가"(원리 일반화)를 scripts/bench-archetype.ts로
 * 재는 데 쓴다. 기본(미설정)은 전체 프롬프트 — 프로덕션 동작 불변.
 */
function stripCanonExamples(text: string): string {
  const startTok = '   - Tame Impala "Elephant"'
  const endTok = '\n\n   kinship 후보 규칙(중요):'
  const a = text.indexOf(startTok)
  const b = text.indexOf(endTok)
  // 앵커를 못 찾으면 조용히 원문을 돌려주지 않는다 — 그러면 ablation이 무음으로
  // 무효가 된다(2026-08-16 각도3 S23). 프롬프트를 고쳤으면 여기 앵커도 같이.
  if (a < 0 || b <= a) throw new Error('stripCanonExamples: 예시 절 앵커를 못 찾음 — 프롬프트 구조 변경 시 앵커 갱신 필요')
  let t = text.slice(0, a) + '   - (예시 쌍 생략 — 검증 모드. 원형 공유의 원리만 적용하라.)' + text.slice(b)
  const before = t
  t = t
    .replace(
      '예: Sex Pistols 시드라면 Beatles "Hey Jude"가 아니라 "Birthday" (White Album)의 중간부 펑크 폭발. ',
      '예: 시그니처 히트가 아니라 시드의 원형이 살아 있는 곡을. '
    )
    .replace(' 예: Beatles "Birthday" 중간 8마디의 반음계적 진행이 Sex Pistols 시드의 직진성과 통하는 식.', '')
    .replace('(La Grange, Birthday가 그 예 — peer로 내리지 마라)', '(peer로 내리지 마라)')
    .replace('(원칙 2: 히트일 필요 없다, "Hey Jude"가 아니라 "Birthday"의 묻힌 순간)', '(원칙 2: 히트일 필요 없다)')
    .replace(' 원형 근거가 확실한 곡이 있으면 정조가 달라도 후보다(La Grange처럼).', ' 원형 근거가 확실한 곡이 있으면 정조가 달라도 후보다.')
  if (t === before) throw new Error('stripCanonExamples: 파트너 곡 언급 문장 앵커를 못 찾음')
  if (/Well Well Well|Things Have Changed|Old Brown Shoe|She's Electric|"Birthday"/.test(t)) {
    throw new Error('stripCanonExamples: 파트너 곡 이름이 남아 있음')
  }
  return t
}

export const isCanonExamplesStripped = () => process.env.KINSHIP_CANON_EXAMPLES === '0'
let cachedPrompt: { stripped: boolean; text: string } | null = null
/**
 * 실제 콜에 쓰이는 시스템 프롬프트(스위치 반영). **호출 시점에** env를 읽는다 —
 * 모듈 스코프 상수였을 때는 스크립트가 import 뒤에 .env.local을 로드하면 스위치가
 * 조용히 무시됐다(2026-08-16 각도3 S2; lib/curator.ts isLeapPhaseBEnabled와 같은 함정).
 */
export function getSystemPromptText(): string {
  const stripped = isCanonExamplesStripped()
  if (cachedPrompt && cachedPrompt.stripped === stripped) return cachedPrompt.text
  const text = stripped ? stripCanonExamples(SYSTEM_PROMPT_FULL) : SYSTEM_PROMPT_FULL
  if (stripped) console.log('[kinship] canon examples STRIPPED from system prompt (KINSHIP_CANON_EXAMPLES=0)')
  cachedPrompt = { stripped, text }
  return text
}

const KINSHIP_TOOL = {
  name: 'submit_kinship_curation',
  description: '분석한 lineage_notes와 4 카테고리 트랙 추천을 제출한다.',
  input_schema: {
    type: 'object' as const,
    required: ['lineage_notes', 'seed_archetypes', 'tracks'],
    properties: {
      lineage_notes: {
        type: 'string',
        description: '시드 분석 + 큐레이션 의도 2-3문장 한국어',
      },
      seed_archetypes: {
        type: 'array',
        minItems: 1,
        maxItems: 6,
        items: { type: 'string' },
        description:
          '시드의 이름 붙일 수 있는 원형 2~4개 (그루브 원형/보컬 발성 모드/화성 장치/구조적 사건/텍스처 정체성). 확신 있는 것만, 아무 곡에나 붙는 말 금지.',
      },
      tracks: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'category',
            'artist',
            'track',
            'album',
            'year',
            'sonic_link',
            'link_dimensions',
            'fit',
          ],
          properties: {
            category: { type: 'string', enum: [...CATEGORIES] },
            artist: { type: 'string' },
            track: { type: 'string' },
            album: { type: 'string' },
            year: { type: 'integer', minimum: 1900, maximum: 2100 },
            sonic_link: { type: 'string' },
            link_dimensions: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              items: { type: 'string', enum: [...LINK_DIMENSIONS] },
            },
            fit: {
              type: 'integer',
              minimum: 0,
              maximum: 10,
              description:
                '이 시드와의 실제 음악적 DNA 일치도 (도약 크기·유명세와 무관). kinship 노출 선별에 쓰인다.',
            },
            kinship_rank: {
              type: 'integer',
              minimum: 1,
              description:
                'kinship 후보에만. 1=가장 강한 친족, 후보끼리 서로 다른 값. 시스템이 이 순서로 노출한다.',
            },
            progression: {
              type: 'string',
              description:
                '그 곡의 주요 코드 진행(로마숫자, 예 "I–III–IV–iv"). 확실히 알 때만. 모르면 생략 — 짐작 금지. 시드 dossier에 장치가 있으면 그 장치를 쓰는 kinship 후보(최소 2곡)에는 필수.',
            },
            artist_alt: {
              type: 'string',
              description:
                'Spotify에 다른 표기로 등록됐을 수 있는 아티스트명(로마자·영문·현지 문자). 한국·일본 등 비영어권 아티스트에 권장. 예: 이소라 → "Lee Sora", 검정치마 → "The Black Skirts". 모르면 생략.',
            },
            track_alt: {
              type: 'string',
              description:
                'Spotify에 다른 표기로 등록됐을 수 있는 곡명(영문 제목 등). 예: 범 내려온다 → "Tiger is Coming". 모르면 생략.',
            },
            shared_archetype: {
              type: 'string',
              description:
                'kinship 후보에 필수: seed_archetypes 중 이 곡이 공유하는 원형 하나(같은 표현으로). 다른 카테고리는 생략.',
            },
          },
        },
      },
    },
  },
}

function renderUserMessage(ctx: SeedContext): string {
  const audioLines: string[] = []
  const a = ctx.audio
  if (a.energy !== undefined) audioLines.push(`- energy: ${a.energy.toFixed(2)}`)
  if (a.valence !== undefined) audioLines.push(`- valence: ${a.valence.toFixed(2)}`)
  if (a.tempo !== undefined) audioLines.push(`- tempo: ${a.tempo.toFixed(0)} BPM`)
  if (a.acousticness !== undefined) audioLines.push(`- acousticness: ${a.acousticness.toFixed(2)}`)
  if (a.danceability !== undefined) audioLines.push(`- danceability: ${a.danceability.toFixed(2)}`)
  if (a.instrumentalness !== undefined) audioLines.push(`- instrumentalness: ${a.instrumentalness.toFixed(2)}`)

  const tonalLines: string[] = []
  const t = ctx.tonal
  if (t.key) tonalLines.push(`- key: ${t.key}`)
  if (t.mode) tonalLines.push(`- mode: ${t.mode}`)
  if (t.time_signature) tonalLines.push(`- time_signature: ${t.time_signature}`)

  return [
    `시드 곡:`,
    `- "${ctx.track.name}" by ${ctx.track.artist}`,
    `- 앨범: ${ctx.track.album} (${ctx.track.year})`,
    ``,
    `Spotify 아티스트 장르: ${ctx.spotifyGenres.length ? ctx.spotifyGenres.join(', ') : '정보 없음'}`,
    `Last.fm 트랙 태그: ${ctx.lastfmTrackTags.length ? ctx.lastfmTrackTags.slice(0, 10).join(', ') : '정보 없음'}`,
    `Last.fm 아티스트 태그: ${ctx.lastfmArtistTags.length ? ctx.lastfmArtistTags.slice(0, 10).join(', ') : '정보 없음'}`,
    audioLines.length ? `Audio features:\n${audioLines.join('\n')}` : `Audio features: 정보 없음`,
    tonalLines.length ? `토널 정보:\n${tonalLines.join('\n')}` : ``,
    ``,
    `청취자 프로파일:`,
    `- librarySophistication: ${ctx.listenerProfile.librarySophistication}`,
    `- seedPopularity: ${ctx.listenerProfile.seedPopularity}`,
    ctx.chainAvoidArtists?.length
      ? `\n추천 제외 아티스트 (디깅 체인 상위에서 이미 등장 — 이들의 곡은 검증 단계에서 자동 드랍되니 제안하지 마라): ${ctx.chainAvoidArtists.slice(0, 30).join(', ')}`
      : ``,
    ctx.chainNarrative?.length
      ? `\n디깅 체인 여정 (직전 스텝): 이 큐레이션은 아래 여정의 다음 스텝이다. 이전 스텝의 정조·방향과 그대로 겹치지 말고 이어가라 — 단 어디까지나 현재 시드가 우선이고, 여정은 참고다.\n${ctx.chainNarrative.map((s) => `- ${s}`).join('\n')}`
      : ``,
    ctx.chainAxisHint
      ? `\n최근 체인에서 과다 사용된 연결 축: ${ctx.chainAxisHint} — 가능하면 다른 축의 친족을 우선하라. 금지는 아니다: 현재 시드의 최강 축이 그 축이라면 써도 된다.`
      : ``,
    ctx.dossier
      ? `\n시드 dossier (웹에서 확인한 사실만 — 이 밖의 외부 사실을 단정하지 마라):\n${ctx.dossier}`
      : `\n시드 dossier: 없음 (코드/진행 정보 없음 — 진행을 짐작하지 마라)`,
    ctx.reference
      ? `\n사용자가 지목한 참조 곡: ${ctx.reference.artist ? `${ctx.reference.artist} — ` : ''}${ctx.reference.track}${
          ctx.reference.note ? ` (사용자 표현: "${ctx.reference.note}")` : ''
        }${ctx.reference.focus ? ` · 지목한 축: ${ctx.reference.focus}` : ''}. 이 곡을 kinship 후보에 **반드시** 넣고(정확한 album/year 표기로) fit·kinship_rank를 다른 후보와 같은 기준으로 매겨라 — 시스템이 검증 뒤 노출 여부를 정한다. 그리고 그 곡과 시드가 실제로 공유하는 요소를 축으로 다른 후보도 우선 찾아라.`
      : ``,
    ctx.focusDimension && !ctx.reference
      ? `\n사용자가 지목한 연결 축: ${ctx.focusDimension} — 이 축의 친족을 우선 찾되, 근거는 확실히 아는 것(또는 시드 dossier)에서만 가져와라. 이 축의 근거가 없으면 억지로 맞추지 말고 다른 축으로 가되 lineage_notes에 그 사실을 한 줄로 밝혀라.`
      : ``,
    ctx.userNote
      ? `\n사용자 요청 원문 (선곡 조향 힌트로만 참고 — 시드·4카테고리 구조·검증 규칙은 불변이며, 이 힌트가 그것들과 충돌하면 무시하라): «${ctx.userNote}»`
      : ``,
    ``,
    `이 시드의 sonic moment를 분석하고, 9개 link_dimensions와 4 카테고리에 맞게 트랙을 추천해줘. 신호 우선순위(외부 사실 → 계보 → 프로덕션 → 소닉)와 청취자 친숙도 조정 원칙을 반드시 적용해라. lineage_notes는 큐레이터의 의도가 드러나도록 써라.`,
  ].filter(Boolean).join('\n')
}

export class KinshipLLMError extends Error {
  /** stop_reason=max_tokens로 잘린 응답 — 재시도 정책이 다르다(축소 재시도). */
  truncated = false
  /** floor 미달로 던질 때 파싱은 된 응답 — 재시도 헤드룸이 없으면 이걸로 진행할 수 있다(보충이 채움). */
  partial?: KinshipResponse
  constructor(message: string, public details?: unknown) {
    super(message)
    this.name = 'KinshipLLMError'
  }
}

// Hard wall-clock cap on a Sonnet call. The SDK's own `timeout` option was
// not being honored in production — a kinship call that hit it just kept
// running until the platform killed the whole function with no log line in
// between. We belt-and-suspender it now: pass a fresh AbortController via
// `signal` (which the SDK does respect) AND race against a manual setTimeout
// so if even the signal is dropped, we still throw before the platform does.
// With Fluid Compute (300s function ceiling, 100s curator cap) the old 35s
// value was needlessly tight and was clipping legitimately-slow calls; 55s
// covers the long tail of the 4-category prompt with margin to spare.
// 2026-08-16: 55s → 90s (하드캡 240s). 느린 상위 모델·큰 후보 풀도 절단 없이 끝나게.
const SONNET_CALL_TIMEOUT_MS = 90_000

// The verify-gap supplement (curator.ts) is a *second* Sonnet call inside the
// same curation. The outer curator hard cap is 100s; after the first call
// (up to 55s) the supplement still has comfortable headroom, but it stays the
// shorter of the two — it only refills one or two categories, not a full
// 7-track curation. If it can't finish in budget it's abandoned (the curation
// still ships with the first call's verified tracks). Lower max_tokens to
// match the smaller job.
const SONNET_SUPPLEMENT_TIMEOUT_MS = 50_000
// 1600, up from 1200: the peer piggyback (curator.ts) can push a worst-case
// refill to ~7 tracks (influence 2 + descendant 1 + kinship 2 + peer 2),
// which didn't fit 1200 and would have tripped the max_tokens guard.
// 1800 (was 1600): 요청 상한 5곡(curator) × 곡당 ~250tok + 여유. 16ms/tok 기준 ≈29s라 30s 콜 캡과
// 같은 자리 — 더 올리려면 캡도 같이 올려야 한다(하드캡 100s 예산 안에서는 여기까지).
// 2026-08-16: 1800 → 2400 (보충 콜 캡 50s, 16ms/tok 기준 ≈38s).
const SONNET_SUPPLEMENT_MAX_TOKENS = 2_400

/**
 * Shared Sonnet invocation: forces the submit_kinship_curation tool, races the
 * SDK call against a manual timeout (the SDK has dropped abort signals on some
 * Vercel runtimes), and returns the raw tool-use input for the caller to parse
 * against whichever schema fits. Throws KinshipLLMError on timeout / no
 * tool_use.
 */
async function callSonnet(args: {
  userContent: string
  timeoutMs: number
  maxTokens: number
  tag: string
  /** Outer abort (the curator's hard cap) — merged with the local timeout so
   * a curation that's already been reported as failed stops burning tokens. */
  signal?: AbortSignal
  /** 사용량 원장(lib/usage.ts) — 있으면 응답 usage를 stage로 기록한다. */
  ledger?: UsageLedger
  stage?: UsageStage
}): Promise<unknown> {
  const { userContent, timeoutMs, maxTokens, tag, signal: outerSignal, ledger, stage } = args
  const tStart = Date.now()
  const controller = new AbortController()
  const timeoutId = setTimeout(
    () => controller.abort(new Error('local timeout')),
    timeoutMs
  )
  const signal = outerSignal
    ? AbortSignal.any([outerSignal, controller.signal])
    : controller.signal

  let resp
  try {
    const apiCall = anthropic().messages.create(
      {
        model: MODELS.kinship,
        // First call passes 2400 (~10 tracks of artist+track+album+year+short
        // sonic_link+link_dimensions plus a 3-line lineage_notes — the
        // overshoot experiment's 9-10 track target). The "shorter sonic_link"
        // rule in the system prompt does most of the work — this is the hard
        // cap that backs it. Supplement calls pass a lower value.
        max_tokens: maxTokens,
        // 0.6 is the sweet spot for this product: low enough that song titles
        // and artists don't drift into hallucination (which would get dropped
        // by Spotify verify and force a retry, costing us wall-clock), high
        // enough that the kinship category keeps surfacing the non-obvious
        // cross-genre picks that justify the whole product. We briefly tried
        // 0.4 thinking it would shave time — no measurable effect, just safer
        // recs.
        temperature: 0.6,
        // The ~11.5k-token system prompt (count_tokens 실측 2026-08-16 — 한국어라 4.5k가 아니다) is static; ephemeral caching (5min
        // TTL) makes retry/supplement calls and digging-chain follow-ups hit
        // the cache instead of re-processing it (input cost -90%, TTFT down).
        // The tools block above it is part of the cached prefix too.
        system: [
          {
            type: 'text' as const,
            text: getSystemPromptText(),
            cache_control: { type: 'ephemeral' as const },
          },
        ],
        tools: [KINSHIP_TOOL],
        tool_choice: { type: 'tool', name: KINSHIP_TOOL.name },
        messages: [{ role: 'user', content: userContent }],
      },
      { signal }
    )

    // Backstop race: if the SDK swallows the abort signal for any reason
    // (it has in the past on some Vercel runtimes), this still throws and
    // lets the caller turn it into an `llm_failed` / abandon the supplement.
    let backstopId: ReturnType<typeof setTimeout> | undefined
    const localTimeout = new Promise<never>((_, reject) => {
      backstopId = setTimeout(
        () =>
          reject(
            new KinshipLLMError(
              `Sonnet call exceeded ${timeoutMs}ms (local race)`
            )
          ),
        timeoutMs + 1_000
      )
    })

    try {
      resp = await Promise.race([apiCall, localTimeout])
    } finally {
      clearTimeout(backstopId)
    }
    if (ledger && stage) ledger.add(stage, usageOf(resp, MODELS.kinship))
    // Log output_tokens alongside elapsed: Sonnet wall-clock is ~linear in
    // output token count, so this is the single number that tells us whether
    // a max_tokens / sonic_link diet would actually buy time and how much.
    // (e.g. "sonnet curate 24800ms out=1180tok" → ~21ms/tok.)
    const out = resp.usage?.output_tokens
    const elapsed = Date.now() - tStart
    console.log(
      `[kinship] sonnet ${tag} ${elapsed}ms` +
        (out !== undefined
          ? ` out=${out}tok (${(elapsed / out).toFixed(1)}ms/tok)`
          : '')
    )
  } catch (err) {
    console.log(
      `[kinship] sonnet ${tag} FAILED after ${Date.now() - tStart}ms: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    if (err instanceof KinshipLLMError) throw err
    throw new KinshipLLMError(
      `Sonnet call failed: ${err instanceof Error ? err.message : String(err)}`,
      err
    )
  } finally {
    clearTimeout(timeoutId)
  }

  // A response clipped by max_tokens leaves the tool JSON truncated, which
  // used to masquerade as "no tool call" / a schema miss and burn a full
  // retry without telling anyone why. Name the real cause so the retry
  // feedback tells Sonnet to shrink the track count.
  if (resp.stop_reason === 'max_tokens') {
    const err = new KinshipLLMError(
      `Sonnet 응답이 max_tokens(${maxTokens})에서 절단됨 — 곡 수를 줄이고 sonic_link를 더 짧게 써서 다시 제출하라`
    )
    err.truncated = true
    throw err
  }

  const toolUse = resp.content.find((b) => b.type === 'tool_use')
  if (!toolUse || toolUse.type !== 'tool_use') {
    throw new KinshipLLMError('Sonnet이 tool을 호출하지 않았습니다.')
  }
  return toolUse.input
}

// A schema-retry needs at least one more full Sonnet call to be worth
// starting. If less than this remains before the curator's hard cap, the
// retry would just get guillotined mid-flight (and was a real contributor to
// the 1-minute timeouts), so we surface the first failure instead. Budget =
// one Sonnet call + a little slack for parse/verify afterward.
const RETRY_MIN_HEADROOM_MS = SONNET_CALL_TIMEOUT_MS + 8_000

// 절단(max_tokens) 전용 축소 재시도: 일반 재시도 창(63s)은 dossier(≤15s)+1차 콜(≤55s)
// 뒤에는 사실상 안 열린다(2026-08-16 각도3 S5). 절단은 "곡 수를 줄여 짧게" 다시
// 부르면 되므로 더 짧은 예산(콜 캡 = 남은 시간 - 슬랙, max_tokens 2400 ≈ 38s)으로
// 한 번 더 시도한다. 그래도 안 열리면 예전처럼 llm_failed.
const COMPACT_RETRY_MIN_HEADROOM_MS = 60_000
const COMPACT_RETRY_MAX_TOKENS = 3000
const COMPACT_RETRY_NOTE =
  '직전 응답이 길이 제한에서 절단됐다. 이번엔 총 9~10곡(influence 2, peer 2, descendant 1, kinship 후보 4~5)만, sonic_link는 40~60자, lineage_notes는 2문장으로 줄여 제출하라. 곡 수보다 절단이 훨씬 나쁘다.'
/** 1차 콜 max_tokens. KINSHIP_MAX_TOKENS_FIRST는 절단 경로 검증용 개발 스위치(프로덕션 미설정). */
const firstCallMaxTokens = () => {
  const o = Number(process.env.KINSHIP_MAX_TOKENS_FIRST)
  return Number.isFinite(o) && o >= 600 ? o : 3400
}

/**
 * Call Sonnet with the seed context. Forces the submit_kinship_curation tool.
 * Validates with zod; on validation failure, retries once with feedback —
 * but only if there's enough wall-clock left before `deadlineMs` for another
 * full call. `deadlineMs` is the absolute epoch-ms cap from the curator; when
 * omitted (e.g. the test-kinship skill calling directly) the retry always
 * fires.
 */
export async function recommendKinship(
  ctx: SeedContext,
  deadlineMs?: number,
  signal?: AbortSignal,
  ledger?: UsageLedger
): Promise<KinshipResponse> {
  const userMessage = renderUserMessage(ctx)

  async function callOnce(extraNote?: string, compact?: { timeoutMs: number }): Promise<KinshipResponse> {
    const input = await callSonnet({
      userContent: extraNote
        ? `${userMessage}\n\n[재시도 메모: ${extraNote}]`
        : userMessage,
      ledger,
      stage: extraNote ? 'kinship_retry' : 'kinship_first',
      timeoutMs: compact ? compact.timeoutMs : SONNET_CALL_TIMEOUT_MS,
      // 3400 (was 2400): kinship 후보 풀(6~7곡, fit/rank 포함)로 총 11~13곡을
      // 목표로 하므로 절단 없이 들어갈 여유. 실측(2026-08-15, 새 프롬프트 6콜):
      // out 2.19~2.89k(1건은 3000 캡에 절단 → 재시도), 16ms/tok, 36~49s. 3400은
      // 목표가 아니라 하드캡 — 16ms/tok 기준 54s라 55s 콜 캡과 거의 같다(캡을
      // 넘길 응답은 어차피 타임아웃). 실제 목표는 ~2.2-2.6k out: kinship 후보
      // sonic_link를 60~80자로 짧게 강제한다. 캘리브레이션 배치로 out 분포 확인.
      maxTokens: compact ? COMPACT_RETRY_MAX_TOKENS : firstCallMaxTokens(),
      tag: compact ? 'curate-compact-retry' : 'curate',
      signal,
    })
    // 상위 구조 → 트랙 단위 관용 파싱 → floor. zod issue 요약을 message에 실어야
    // 재시도 노트(callOnce의 extraNote)로 전달된다 — "스키마 불만족"만으론 Sonnet이
    // 뭘 고칠지 모른다. 중복 제거 + 300자 캡(긴 노트는 오히려 순응도를 해침).
    const top = TopLevelSchema.safeParse(input)
    if (!top.success) {
      const issueSummary = [...new Set(top.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))]
        .join('; ')
        .slice(0, 300)
      throw new KinshipLLMError(
        `Sonnet 응답이 스키마를 만족하지 못함: ${issueSummary}`,
        top.error.flatten()
      )
    }
    const tol = parseTracksTolerant(top.data.tracks)
    if (tol.dropped > 0) {
      console.log(
        `[kinship] dropped ${tol.dropped} malformed track(s): ${tol.issues.slice(0, 3).join(' | ')}`
      )
    }
    const parsed = { data: { lineage_notes: top.data.lineage_notes, seed_archetypes: top.data.seed_archetypes, tracks: tol.tracks } }
    // Sonnet이 프롬프트 금지에도 마크다운 볼드를 섞는 경우가 있어 생성
    // 시점에 강조 마커를 벗긴다 (UI는 플레인 텍스트 렌더 — "**일관형**"
    // 별표 노출 방지).
    const response: KinshipResponse = {
      lineage_notes: stripMarkdownEmphasis(parsed.data.lineage_notes),
      seed_archetypes: parsed.data.seed_archetypes,
      tracks: parsed.data.tracks.map((t) => ({
        ...t,
        sonic_link: stripMarkdownEmphasis(t.sonic_link),
      })),
    }
    const floorMsg = floorIssues(tol.tracks)
    if (floorMsg) {
      const err = new KinshipLLMError(
        `Sonnet 응답이 스키마를 만족하지 못함: ${floorMsg}${tol.dropped ? ` (형식 오류로 버린 트랙 ${tol.dropped}: ${tol.issues.slice(0, 2).join('; ')})` : ''}`.slice(0, 400)
      )
      err.partial = response
      throw err
    }
    return response
  }

  // floor 미달인데 재시도 헤드룸이 없을 때의 최소 생존선: kinship 후보 2곡 이상 + 다른 카테고리 합 2곡
  // 이상 + 총 5곡 이상이면 이 응답으로 진행한다 — 나머지는 보충 콜(influence 2·descendant 1·
  // kinship 2·peer 1 floor)이 채운다. 예전엔 여기서 llm_failed로 죽어 45초짜리 정상 응답이 통째로
  // 버려졌다(2026-08-16 ryo(supercell) 실패: 2,990tok 응답 → floor 미달 → 헤드룸 42s < 63s → 실패).
  function viableFallback(r: KinshipResponse): boolean {
    const n = (c: Category) => r.tracks.filter((t) => t.category === c).length
    return n('kinship') >= 2 && n('influence') + n('peer') + n('descendant') >= 2 && r.tracks.length >= 5
  }

  try {
    return await callOnce()
  } catch (err) {
    if (err instanceof KinshipLLMError) {
      // No retry if the curation has already been aborted (hard cap fired) or
      // there's no room for a second full call before the hard cap.
      if (signal?.aborted) throw err
      const remaining =
        deadlineMs === undefined ? Infinity : deadlineMs - Date.now()
      if (remaining < RETRY_MIN_HEADROOM_MS) {
        // 절단이면 축소 재시도 창(34s)이라도 열려 있는지 본다.
        if (err.truncated && remaining >= COMPACT_RETRY_MIN_HEADROOM_MS) {
          const timeoutMs = Math.min(SONNET_CALL_TIMEOUT_MS, remaining - 6_000)
          console.log(`[kinship] truncated, ${remaining}ms left — compact retry (${timeoutMs}ms cap, max_tokens ${COMPACT_RETRY_MAX_TOKENS})`)
          return await callOnce(COMPACT_RETRY_NOTE, { timeoutMs })
        }
        if (err.partial && viableFallback(err.partial)) {
          console.log(
            `[kinship] floor short but only ${remaining}ms left — proceeding with ${err.partial.tracks.length} tracks, supplement will top up (${err.message.slice(0, 160)})`
          )
          return err.partial
        }
        console.log(
          `[kinship] ${err.truncated ? 'truncated' : 'schema miss'} but only ${remaining}ms left — skipping retry: ${err.message.slice(0, 200)}`
        )
        throw err
      }
      // One retry with the validation message as feedback (절단이면 축소 지시).
      return await callOnce(
        err.truncated ? COMPACT_RETRY_NOTE : err.message,
        err.truncated ? { timeoutMs: SONNET_CALL_TIMEOUT_MS } : undefined
      )
    }
    throw err
  }
}

/**
 * Verify-gap supplement: after the curator runs Spotify verification, a
 * category can fall BELOW its schema floor even though the original response
 * satisfied it (some of the LLM's picks failed verify — e.g. a single-only
 * track whose album/year can't be matched, leaving kinship at 1 under a floor
 * of 2). This asks Sonnet to refill ONLY the deficient categories by the
 * shortfall amount, steering it toward verify-friendly picks (tracks on a
 * proper studio album) and away from anything it already proposed.
 *
 * Best-effort: on any failure (timeout, no tool_use, schema miss) it returns an
 * empty track list so the curation still ships with whatever the first call
 * verified. Never throws.
 */
// Reuses catalog.ts's VerifyFailReason (type-only import, lockstep enforced
// by the compiler). infra_failure never appears here — an infra failure is
// not the LLM's fault; the curator retries it instead of asking Sonnet to
// "fix" anything.
export type SupplementVerifyFailure = {
  artist: string
  track: string
  reason: VerifyFailReason
  nearest?: {
    artist?: string
    track?: string
    album: string
    year: number | null
  }
  /** 그 아티스트의 실제 Spotify 곡 목록(인기순, 제목·앨범·연도) — 보충 콜이 제목 오기·영문
   * 제목을 실제 목록에서 고르게 하는 근거. curator가 실패 아티스트별로 붙인다(lib/spotify/catalog.ts
   * fetchArtistCatalog, 검색 1회, 아티스트 ≤6). 없으면 nearest 힌트만. */
  catalog?: {
    credit: string
    tracks: { title: string; album: string; year: number | null }[]
  }
}

function renderCatalogLine(f: SupplementVerifyFailure): string {
  if (!f.catalog || f.catalog.tracks.length === 0) return ''
  const list = f.catalog.tracks
    .map((t) => `"${t.title}" (${t.album}${t.year ? `, ${t.year}` : ''})`)
    .join(' · ')
  return `\n    ↳ Spotify에 실제로 있는 "${f.catalog.credit}"의 곡(인기순 상위 ${f.catalog.tracks.length}): ${list}`
}

function renderFailureLine(f: SupplementVerifyFailure): string {
  return renderFailureBody(f) + renderCatalogLine(f)
}

function renderFailureBody(f: SupplementVerifyFailure): string {
  // 최근접 후보의 크레딧이 주장과 다르면 표기 — "The Stooges"로 냈는데
  // Spotify 크레딧이 다른 형태인 클래스를 Sonnet이 고칠 수 있게.
  const credit =
    f.nearest?.artist &&
    f.nearest.artist.trim().toLowerCase() !== f.artist.trim().toLowerCase()
      ? ` — 크레딧 "${f.nearest.artist}"`
      : ''
  switch (f.reason) {
    case 'not_found':
      return `- ${f.artist} — ${f.track}: Spotify에서 이 아티스트의 이 곡을 찾지 못함${
        f.nearest?.artist
          ? ` (같은 제목이 "${f.nearest.artist}" 명의로 존재${
              f.nearest.album
                ? ` — "${f.nearest.album}"${f.nearest.year ? `, ${f.nearest.year}` : ''}`
                : ''
            }. 같은 곡이라 단정할 수는 없으니, 그 아티스트가 네가 의도한 곡의 실제 크레딧이면 artist 표기를 고쳐 재제출하고, 아니면 다른 곡으로)`
          : ' (표기 오류이거나 존재하지 않는 곡 — 다른 곡으로 대체하라)'
      }`
    case 'title_mismatch':
      return `- ${f.artist} — ${f.track}: 곡 제목 불일치${
        f.nearest?.track
          ? ` (Spotify에서 그 아티스트의 최근접 곡: "${f.nearest.track}" — 이 제목이 맞다면 표기를 고쳐 다시 내고, 아니면 다른 곡으로)`
          : ' (제목 표기를 고치거나 다른 곡으로)'
      }`
    case 'album_mismatch':
      return `- ${f.artist} — ${f.track}: album 불일치${
        f.nearest ? ` (Spotify에서 확인된 최근접 수록: "${f.nearest.album}"${f.nearest.year ? `, ${f.nearest.year}` : ''}${credit})` : ''
      }`
    case 'year_mismatch':
      return `- ${f.artist} — ${f.track}: 발매연도 불일치${
        f.nearest ? ` (Spotify 기준: "${f.nearest.album}" = ${f.nearest.year}년${credit})` : ''
      }`
  }
}

export async function supplementKinship(args: {
  ctx: SeedContext
  // category → how many more verified tracks we'd like (a soft target)
  deficits: { category: Category; want: number }[]
  // (artist, track) pairs already proposed — don't repeat these
  avoid: { artist: string; track: string }[]
  // first-pass verify failures, so Sonnet fixes metadata instead of guessing
  verifyFailures?: SupplementVerifyFailure[]
  // leap Phase B(B0): 1차 kinship 픽 중 도약이 약하다고 감사된 곡들 —
  // 픽 자체는 유지되지만 floor에서 제외됐으니 "강을 건너는" 픽으로 채우라는
  // 피드백. "artist — track" 형태의 라인들.
  weakLeapNotes?: string[]
  signal?: AbortSignal
  ledger?: UsageLedger
}): Promise<SupplementResult> {
  const { ctx, deficits, avoid, verifyFailures, weakLeapNotes, signal, ledger } = args
  if (deficits.length === 0) {
    return { tracks: [], outcome: 'empty', rawReturned: 0 }
  }

  const deficitLines = deficits
    .map((d) => `- ${d.category}: ${d.want}곡 더`)
    .join('\n')
  const avoidLines = avoid
    .slice(0, 40)
    .map((a) => `- ${a.artist} — ${a.track}`)
    .join('\n')
  const failureLines = (verifyFailures ?? [])
    .slice(0, 12)
    .map(renderFailureLine)
    .join('\n')

  const userContent = [
    renderUserMessage(ctx),
    ``,
    `[보충 요청] 위 시드에 대한 1차 추천 중 일부 카테고리가 Spotify 검증에서 탈락해 최소 개수에 못 미친다. 아래 카테고리만 부족한 만큼 추가로 채워라:`,
    deficitLines,
    ``,
    ...(failureLines
      ? [
          `1차 탈락 곡과 사유 (같은 실수를 반복하지 마라 — album/year 불일치는 해당 곡을 Spotify 정규판 표기로 고쳐 다시 내도 된다. 탈락 곡 아래에 "Spotify에 실제로 있는 곡" 목록이 붙어 있으면 네가 의도한 곡이 그 안에 있는지 보고, 있으면 그 목록의 표기(크레딧·제목·앨범·연도) 그대로 다시 내라. 없으면 그 곡은 없는 것이니 다른 곡으로):`,
          failureLines,
          ``,
        ]
      : []),
    ...(weakLeapNotes?.length
      ? [
          `도약 감사에서 약하다고 판정된 1차 kinship 픽 (곡 자체는 유지되지만 kinship 최소 개수 계산에서 제외됐다 — 아래 곡들처럼 시드와 동시대·동장르에 머물지 말고, 시대나 장르의 강을 확실히 건너는 픽으로 채워라):`,
          ...weakLeapNotes.map((w) => `- ${w}`),
          ``,
        ]
      : []),
    `반드시 지켜라:`,
    `- 위에 나열된 카테고리의 곡만 제출한다. 다른 카테고리는 비워도 된다. 표기된 수만큼 제출하라 — 부족분보다 1곡 여유가 이미 반영돼 있고, 노출은 검증 통과분만 되니 초과를 걱정할 필요 없다.`,
    `- 모든 곡에 fit(0~10, 이 시드와의 실제 DNA 일치도)을 매겨라. kinship은 검증 뒤 fit 순으로 노출된다 — 시드의 구체 요소를 sonic_link에 적고, 어떤 시드에도 붙는 대표곡보다 이 시드에 맞는 곡에 높은 fit을.`,
    `- 보충 응답은 짧게: sonic_link는 40~60자 한 문장, progression은 확실할 때만. 응답이 길면 잘려서 전부 버려진다.`,
    ...(ctx.seedArchetypes?.length
      ? [
          `- 시드 원형(1차 분석): ${ctx.seedArchetypes.join(' / ')}. kinship 후보는 이 중 하나를 공유해야 하며 shared_archetype에 그 원형을 적어라. 정조만 같은 곡은 kinship이 아니다.`,
        ]
      : []),
    `- 표기는 정확히: artist는 Spotify 크레딧 표기(크레딧 중 하나와 정확 일치), 제목은 본 제목(리마스터 류 부제만 무시 — 라이브/데모는 다른 곡 취급). album/year는 아는 대로 정확히(처음 실린 정규 앨범명·오리지널 연도) — 곡의 정체성이 맞으면 판은 시스템이 보정한다.`,
    `- 아래 곡들은 1차에서 이미 제안됐으니 반복하지 마라 (단, 위 "탈락 곡"을 artist/track/album/year 표기만 고쳐 다시 내는 것은 허용 — 곡 자체를 바꾸지 않고 메타데이터를 교정하는 재제출이다):`,
    avoidLines || '- (없음)',
  ].join('\n')

  try {
    const input = await callSonnet({
      userContent,
      timeoutMs: SONNET_SUPPLEMENT_TIMEOUT_MS,
      maxTokens: SONNET_SUPPLEMENT_MAX_TOKENS,
      tag: 'supplement',
      signal,
      ledger,
      stage: 'kinship_supplement',
    })
    const rawTracks = (input as { tracks?: unknown } | null)?.tracks
    const tol = parseTracksTolerant(rawTracks)
    if (tol.dropped > 0) {
      console.log(`[kinship] supplement dropped ${tol.dropped} malformed track(s): ${tol.issues.slice(0, 2).join(' | ')}`)
    }
    if (tol.tracks.length === 0) {
      console.log('[kinship] supplement schema miss — shipping without it')
      return { tracks: [], outcome: 'schema_miss', rawReturned: 0 }
    }
    const parsed = { data: { tracks: tol.tracks } }
    // Keep only the categories we actually asked for; Sonnet sometimes throws
    // in an extra kinship pick "for free" which would skew the curation.
    const wanted = new Set(deficits.map((d) => d.category))
    const tracks = parsed.data.tracks
      .filter((t) => wanted.has(t.category))
      .map((t) => ({ ...t, sonic_link: stripMarkdownEmphasis(t.sonic_link) }))
    return {
      tracks,
      outcome:
        tracks.length > 0
          ? 'ok'
          : // 반환은 있었는데 요청 카테고리 필터가 전부 걸러낸 케이스
            'filtered_empty',
      rawReturned: parsed.data.tracks.length,
    }
  } catch (err) {
    console.log('[kinship] supplement failed — shipping without it')
    // timeout vs 기타 실패 구분은 메시지 휴리스틱: 로컬 타임아웃은 abort
    // ("aborted") 또는 백스톱 race("exceeded")로 표면화된다. outer 하드캡
    // abort도 예산 소진이므로 timeout으로 분류.
    const msg = err instanceof Error ? err.message : String(err)
    return {
      tracks: [],
      outcome: /timeout|exceeded|abort/i.test(msg) ? 'timeout' : 'failed',
      rawReturned: 0,
    }
  }
}
