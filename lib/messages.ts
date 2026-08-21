/**
 * Single source for user-facing strings.
 *
 * Why a flat object instead of t("auth.error.session_expired") style:
 * - No runtime lookup overhead, TypeScript catches typos.
 * - When we add i18n later, swap this module for a locale-keyed variant
 *   (`messages.ko.ts` / `messages.en.ts`) and a tiny `getMessages(locale)`
 *   accessor. Call sites stay identical.
 *
 * Rules:
 * - All strings shown to the user go here. No inline Korean in components/routes.
 * - Functions for dynamic strings (with placeholders) live here too.
 * - Keep keys grouped by feature.
 */

export const messages = {
  app: {
    title: 'Liner Chat',
    wordmark: 'Liner',
    tagline: '한 곡에서 시작해 멀리 닮은 곡까지 따라가는 큐레이션.',
    /** 헤더 오른쪽 칩. 이 앱에 로그인이 없다는 사실을 먼저 알린다. */
    noLogin: '로그인 없이 바로',
  },

  /*
   * 카테고리 표시 이름 (2026-08-16). 내부 enum(influence/peer/descendant/
   * kinship)과 DB·프롬프트·API 계약은 그대로 두고 화면 문구만 바꿨다.
   * `친족`은 일상에서 잘 안 쓰는 말이라 걷어냈다. 영어 부제(INFLUENCES 등)와
   * `the crossing` 부제도 삭제. 근거는 docs/design-system.md.
   */
  curation: {
    categories: {
      influence: '뿌리가 된 곡',
      peer: '같은 시기의 곡',
      descendant: '이어받은 곡',
      kinship: '멀리서 닮은 곡',
    } as const,
    /** 섹션 헤더의 mono 대문자 병기 (예: 뿌리가 된 곡 · INFLUENCES 3) */
    categoriesEn: {
      influence: 'INFLUENCES',
      peer: 'CONTEMPORARIES',
      descendant: 'DESCENDANTS',
      kinship: 'KINSHIP',
    } as const,
    /** kinship 섹션 위 이탤릭 부제. 이 페이지에서 한 번 나오는 전환 신호. */
    kinshipKicker: 'the crossing',
    /** kinship 패널 안, 섹션 제목 아래 한 줄 */
    kinshipLead: '장르도 시대도 다른데 같은 원형을 쓰는 곡들입니다. 이 큐레이션의 목적지예요.',
    /** 섹션 헤더 오른쪽 개수 pill (예: 3곡) */
    trackCount: (n: number) => `${n}곡`,
    actions: {
      digDeeper: '더 파보기',
      openResult: '결과 보기',
      digLocked: '다른 곡을 파는 중이에요',
      play: '재생',
      share: '공유',
      back: '뒤로',
    },
    seedLabel: 'SEED',
    /** 큐레이터 노트 위 라벨 */
    notesLabel: '큐레이터 노트',
    /** 헤더·푸터의 큐레이션 번호 (예: 큐레이션 #248) */
    label: (id: number) => `큐레이션 #${id}`,
    nowDigging: 'NOW DIGGING',
    playerEmpty: '트랙을 선택하면 여기서 재생됩니다',
    /** 하단 독의 위치 표기 (예: 9번째 · 멀리서 닮은 곡) */
    playingPosition: (index: number, total: number) => `${index}번째 / 전체 ${total}곡`,
    parentBreadcrumb: (artistTrack: string) => `← 이전 기준 곡: ${artistTrack}`,
    notFound: '존재하지 않는 큐레이션이에요.',
    statsLine: (s: {
      proposedByLLM: number
      verifiedOnSpotify: number
      droppedAsDuplicate: number
      droppedByDiversity: number
      droppedByInfra?: number
    }) =>
      `LLM 제안 ${s.proposedByLLM} · Spotify 검증 ${s.verifiedOnSpotify} · 중복 제외 ${s.droppedAsDuplicate} · 다양성 ${s.droppedByDiversity}` +
      (s.droppedByInfra ? ` · 인프라 실패 ${s.droppedByInfra}` : ''),
    linkDimensionLabels: {
      mood: '분위기',
      structure: '구성',
      texture: '텍스처',
      narrative: '내러티브',
      groove: '그루브',
      vocal_style: '창법',
      melody: '멜로디',
      progression: '진행',
      tempo_feel: '템포·박자',
    } as const,
  },

  chat: {
    heading: '오늘은 어디를 파볼까요?',
    /**
     * 홈 헤드라인. 화면에서 가장 큰 글자라 줄바꿈 위치를 자동에 맡기지 않는다
     * (좁은 폭에서 "파볼" / "까요?"로 잘리면 읽히지 않는다).
     */
    headingLines: ['오늘은 어디를', '파볼까요?'] as const,
    recentHeading: '최근 디깅',
    /** 최근 디깅 패널 제목 옆 부제 */
    recentSubheading: '이어서 파보기',
    recentEmpty: {
      title: '아직 디깅 기록이 없어요',
      body: '위에서 곡을 하나 골라보세요.',
    },
    /** 최근 디깅 클러스터 카드의 부제 (예: Troye Sivan · 9곡) */
    diggingSummary: (artist: string, count: number) => `${artist} · ${count}곡`,
    smallTalk:
      '음악 큐레이션을 도와드려요. "Tame Impala Elephant 같은 거 추천해줘"처럼 좋아하는 곡 하나를 알려주면 그 곡과 멀리서 닮은 곡들을 찾아드려요.',
    error: '응답 처리 중 오류가 났어요. 잠시 후 다시 시도해주세요.',
    emptyInput: '메시지를 입력해주세요.',
  },

  // Pipeline-level user-facing failures (see docs/curation-pipeline.md).
  // Each entry is structured so the UI can show a heading + body + optional
  // action button (href + label) instead of dumping a raw message.
  pipeline: {
    seedNotFound: {
      title: '그 곡을 못 찾았어요',
      body:
        '아티스트 이름과 곡 제목을 같이 적어주면 좋아요. 예: "Tame Impala Elephant 같은 거 추천해줘".',
    },
    llmFailed: {
      title: '추천을 만들지 못했어요',
      body: '잠시 후 다시 시도해주세요. 같은 시드로 한 번 더 보내봐도 좋아요.',
    },
    allDropped: {
      title: '확인된 추천이 없어요',
      body:
        '추천 후보들이 Spotify 검색에서 확인이 안 됐어요. 다른 시드 곡으로 시도해주세요.',
    },
    rateLimited: {
      title: '잠시 쉬어가요',
      body: '짧은 시간에 요청이 많아 잠깐 멈췄어요. 몇 분 뒤에 다시 시도해주세요.',
    },
    budgetExhausted: {
      title: '오늘 몫을 다 썼어요',
      body: '하루 사용량 한도에 닿았어요. 내일 다시 시도해주세요. 지금까지 만든 큐레이션은 아래 최근 기록에서 볼 수 있어요.',
    },
    duplicateSeed: {
      title: '같은 곡을 방금 큐레이션했어요',
      body: '몇 분 안에 같은 곡을 다시 부르면 새로 만들지 않고 방금 결과로 안내해요.',
      action: '방금 결과 보기',
    },
    unknown: {
      title: '알 수 없는 오류',
      body: '잠시 후 다시 시도해주세요. 계속되면 알려주세요.',
    },
    timedOut: {
      title: '응답이 너무 늦어요',
      body: '5분이 지나도 결과가 안 왔어요. 잠시 후 다시 시도하거나, 새로고침해서 최근 기록을 확인해주세요.',
    },
  },

  // 메인 입력창의 시드 곡 선택 목록 ("가수 제목" 입력 → Spotify 검색 결과 → 선택)
  seedPicker: {
    placeholder: '가수 제목 (예: Tame Impala Elephant)',
    hint: '↑ ↓ 로 고르고 Enter. 목록 없이 Enter를 치면 문장 그대로 보내요.',
    /** 입력 줄 아래 두 조각으로 나눠 붙는 짧은 안내 */
    enterHint: '가수와 곡 제목을 적고 Enter',
    arrowHint: '↑ ↓ 로 아래 목록에서 고르기',
    searching: '찾는 중…',
    noMatches: '검색 결과가 없어요. 철자를 바꾸거나 문장으로 보내보세요.',
    failed: '곡 검색이 잠시 안 돼요. 문장으로 보내면 서버가 대신 찾아요.',
    picked: (artist: string, track: string) => `기준 곡: ${artist} · ${track}`,
    clearPicked: '선택 해제',
  },

  /*
   * 시드 곡 예시 칩. 라벨은 곡 이름만 적는다 — 입력창이 바로 위에 있으므로
   * "~같은 거 추천해줘"까지 보여줄 필요가 없다. query가 실제로 보내는 문장이다.
   * ("직접 곡 적기" 칩은 뺐다. 입력창 자체가 그 역할이다.)
   */
  seedChips: [
    { label: 'Tame Impala — Elephant', query: 'Tame Impala Elephant 같은 거 추천해줘' },
    { label: '한로로 — 입춘', query: '한로로 입춘 같은 거 추천해줘' },
  ] as const,

  // 큐레이션 대기 UI (최대 5분). 단계 문구는 파이프라인의 대략적 순서·소요를 따른 "예상"이다.
  progress: {
    title: '큐레이션 중',
    maxWaitNote: '길면 5분까지 걸릴 수 있어요. 이 화면을 유지해주세요.',
    longWaitNote: '평소보다 오래 걸리고 있어요. 조금만 더 기다려주세요.',
    elapsed: (sec: number) => {
      const m = Math.floor(sec / 60)
      const s = sec % 60
      return `${m}:${s.toString().padStart(2, '0')}`
    },
    /** 경과 초 → 예상 단계 문구 (from 초 이상일 때 적용, 마지막 항목이 그 뒤 전부) */
    phases: [
      { from: 0, text: '곡을 확인하고 코드·평론 사실을 모으는 중' },
      { from: 12, text: '닮은 곡 후보를 고르는 중 (가장 오래 걸리는 단계)' },
      { from: 55, text: 'Spotify에서 실제 곡인지 확인하는 중' },
      { from: 66, text: '후보를 다시 채점하는 중' },
      { from: 80, text: '부족한 칸을 보충하는 중' },
      { from: 110, text: '마무리하는 중, 조금만 더' },
    ],
    digging: (sec: number) => `디깅 중… ${sec}초`,
  },

  // 하단 재생 바 (Spotify 임베드 하나를 loadEntity로 갈아끼운다)
  player: {
    play: '재생',
    pause: '일시정지',
    loading: '플레이어 준비 중…',
    unavailable: '재생을 준비하지 못했어요. 아래 Spotify 플레이어를 직접 눌러주세요.',
  },

  notFoundPage: {
    title: '존재하지 않는 페이지예요',
    body: '주소를 다시 확인하거나 처음으로 돌아가주세요.',
    action: '처음으로',
  },
} as const

/** Curator error code → structured user message. */
export type PipelineErrorKey = keyof typeof messages.pipeline
const PIPELINE_BY_CURATOR_CODE: Record<string, PipelineErrorKey> = {
  seed_not_found: 'seedNotFound',
  llm_failed: 'llmFailed',
  all_dropped: 'allDropped',
  rate_limited: 'rateLimited',
  budget_exhausted: 'budgetExhausted',
  duplicate: 'duplicateSeed',
  unknown: 'unknown',
}
export function pipelineErrorFor(code: string) {
  const key = PIPELINE_BY_CURATOR_CODE[code] ?? 'unknown'
  return messages.pipeline[key]
}
