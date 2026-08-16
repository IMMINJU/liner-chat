import { eq, inArray } from 'drizzle-orm'
import { db } from '@/db/client'
import { artists, curationTracks, curations, tracks } from '@/db/schema'
import { getArtistTopTags, getTrackTopTags } from './lastfm'
import { auditKinshipLeaps } from './leap'
import { buildSeedDossier, renderDossierForJudge, renderDossierForPrompt } from './dossier'
import { createUsageLedger, estimateLedgerUsd, type UsageLedger } from './usage'
import {
  judgeKinshipFit,
  KINSHIP_JUDGE_TIMEOUT_MS,
  type JudgeVerdict,
} from './kinshipJudge'
import { LOCAL_USER, ensureLocalUser } from './localUser'
import { upsertArtistsFromTracks, upsertTracks } from './spotify/upsert'
import type { PipelineStatsV1 } from './pipelineStats'
import {
  CATEGORIES,
  CATEGORY_FLOORS,
  isRecentSeed,
  recommendKinship,
  supplementKinship,
  type Category,
  type KinshipResponse,
  type SeedContext,
  type LinkDimension,
  type SupplementVerifyFailure,
  type TrackRec,
} from './kinship'
import {
  fetchArtistCatalog,
  getArtist,
  getTrack,
  searchOneTrack,
  verifyTrack,
  RELAX_KINDS,
  VERIFY_FAIL_REASONS,
  type RelaxKind,
  type VerifiedTrack,
} from './spotify/catalog'
import {
  SpotifyAuthError,
  SpotifyClientError,
  SpotifyRateLimitError,
  SpotifyServerError,
} from './spotify/errors'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CurationSeedInput =
  | { type: 'track_id'; track_id: string }
  | {
      type: 'track_text'
      track_query: string
      /** intent가 아티스트/제목 경계를 확실히 안 경우만 — 시드 해석의
       * 필드필터 tier를 활성화 (미스 시 free-text 폴백). */
      artist_hint?: string
      track_hint?: string
    }

export type CurationTrackCard = {
  id: string
  name: string
  artist: string
  album: string | null
  year: number | null
  spotifyUrl: string | null
  previewUrl: string | null
  coverUrl: string | null
  category: Category
  sonic_link: string
  link_dimensions: string[]
}

export type CurateOk = {
  ok: true
  curationId: number
  seed: {
    id: string
    name: string
    artist: string
    album: string | null
    year: number | null
    spotifyUrl: string | null
    previewUrl: string | null
  }
  lineage_notes: string
  categories: {
    influence: CurationTrackCard[]
    peer: CurationTrackCard[]
    descendant: CurationTrackCard[]
    kinship: CurationTrackCard[]
  }
  stats: {
    proposedByLLM: number
    verifiedOnSpotify: number
    droppedAsDuplicate: number
    droppedByDiversity: number
    // Spotify infra failures (429/5xx/timeout, after one retry) — tracked
    // separately so a rate-limit burst never reads as "the LLM hallucinated".
    droppedByInfra: number
  }
}

export type CurateError = {
  ok: false
  code: 'seed_not_found' | 'llm_failed' | 'all_dropped' | 'unknown'
  message: string
}

export type CurateResult = CurateOk | CurateError

// ---------------------------------------------------------------------------
// Seed resolution
// ---------------------------------------------------------------------------

type ResolvedSeed = {
  trackId: string
  name: string
  artistId: string
  artistName: string
  album: string
  year: number
  popularity: number
  spotifyUrl: string | null
  previewUrl: string | null
}

async function resolveSeed(
  input: CurationSeedInput
): Promise<ResolvedSeed | null> {
  if (input.type === 'track_text') {
    const hit = await searchOneTrack(input.track_query, {
      artistHint: input.artist_hint,
      trackHint: input.track_hint,
    })
    if (!hit) return null
    return {
      trackId: hit.id,
      name: hit.name,
      artistId: hit.artists[0]?.id ?? '',
      artistName: hit.artists[0]?.name ?? '',
      album: hit.album?.name ?? '',
      year: Number((hit.album?.release_date ?? '').slice(0, 4)) || 0,
      popularity: hit.popularity,
      spotifyUrl: hit.external_urls?.spotify ?? null,
      previewUrl: hit.preview_url ?? null,
    }
  }

  const fresh = await getTrack(input.track_id)
  if (!fresh) return null
  // track_id 시드도 tracks/artists에 먼저 upsert한다. 예전엔 track_id가 디깅 버튼(이미 DB에 있는
  // 곡)에서만 왔지만, 2026-08-16 메인 입력창의 곡 선택 목록(/api/tracks/search)이 Spotify 검색
  // 결과의 id를 그대로 보내면서 DB에 없는 시드가 생겼다 — 큐레이션이 끝까지 다 돌고 저장에서
  // seed_track_id FK 위반으로 실패했다(존박 "Falling", 63s·$0.18 낭비).
  await upsertArtistsFromTracks([fresh])
  await upsertTracks([fresh])
  return {
    trackId: fresh.id,
    name: fresh.name,
    artistId: fresh.artists[0]?.id ?? '',
    artistName: fresh.artists[0]?.name ?? '',
    album: fresh.album?.name ?? '',
    year: Number((fresh.album?.release_date ?? '').slice(0, 4)) || 0,
    popularity: fresh.popularity,
    spotifyUrl: fresh.external_urls?.spotify ?? null,
    previewUrl: fresh.preview_url ?? null,
  }
}

// ---------------------------------------------------------------------------
// Seed context
// ---------------------------------------------------------------------------

async function buildSeedContext(seed: ResolvedSeed): Promise<SeedContext> {
  const [artist, trackTags, artistTags] = await Promise.all([
    seed.artistId ? getArtist(seed.artistId) : Promise.resolve(null),
    getTrackTopTags(seed.artistName, seed.name).catch(() => []),
    getArtistTopTags(seed.artistName).catch(() => []),
  ])

  // Spotify made /v1/audio-features private to apps created after 2024-11-27.
  // We were created after the cut-off, so audio/tonal are always empty; the
  // shape is preserved so the kinship prompt template doesn't need to branch.
  const audio: SeedContext['audio'] = {}
  const tonal: SeedContext['tonal'] = {}

  // "shoegaze(100), dream pop(85)" — Last.fm counts are relative weights
  // (top tag = 100). Passing them lets Sonnet tell a seed's dominant signal
  // from tail noise instead of reading all tags as equal.
  const withWeight = (t: { name: string; count: number }) =>
    t.count > 0 ? `${t.name}(${t.count})` : t.name

  return {
    track: {
      name: seed.name,
      artist: seed.artistName,
      album: seed.album,
      year: seed.year,
    },
    spotifyGenres: artist?.genres ?? [],
    lastfmTrackTags: trackTags.map(withWeight),
    lastfmArtistTags: artistTags.map(withWeight),
    audio,
    tonal,
    // Login-less mode: there's no user library to profile, so accessibility
    // tuning falls back to 'mixed' (balanced). The seed track's *own*
    // popularity is still a real signal and is passed through.
    listenerProfile: {
      seedPopularity: seed.popularity,
      librarySophistication: 'mixed',
    },
  }
}

// ---------------------------------------------------------------------------
// Verify + filter + diversify
// ---------------------------------------------------------------------------

type RecWithVerified = {
  category: Category
  artistId: string
  artistName: string
  trackId: string
  trackName: string
  album: string | null
  year: number | null
  spotifyUrl: string | null
  previewUrl: string | null
  coverUrl: string | null
  sonic_link: string
  link_dimensions: string[]
  /** LLM 자기신고 적합도(0~10). kinship 노출 선별(selectKinshipByFit)에만 쓰인다. */
  fit: number
  /** kinship 후보만: LLM이 매긴 명시적 순위(1=최강). 선별의 1차 키. */
  kinshipRank: number | null
}

/** LLM 제안 1건의 처리 결과 — pipeline_stats.proposals의 원료. verifyBatch가
 * 매 제안에 대해 하나씩 만들고, kinship 선별이 shown/surplus를 갈라 적는다. */
type ProposalOutcome = NonNullable<PipelineStatsV1['proposals']>[number] & {
  /** accepted 제안만: RecWithVerified와 잇는 키 (선별 후 status 갱신용) */
  trackId?: string
}

/**
 * Walk up the curation parent chain (max 50 hops as a safety net) and collect:
 *   - artistIds from every recommendation track in every ancestor
 *   - artistIds from every ancestor's seed track (except the chain root)
 *
 * The root seed's artist is intentionally excluded so the user's original
 * seed artist can keep surfacing across the chain (we recommend per-track,
 * not per-artist). Aborts if any ancestor is owned by a different user.
 */
async function collectChainContext(parentCurationId: number): Promise<{
  chainArtistIds: Set<string>
  chainArtistNames: string[]
  /** 직전(최대 2개) 조상의 "『시드명』 → lineage_notes 첫 문장" — 여정 연속성
   * 힌트로 프롬프트에 들어간다. 항상 가장 가까운 조상 기준이므로 체인이
   * 3스텝 이상이면 루트는 자연히 밀려난다 (1-hop 체인에서는 부모가 곧
   * 루트라 그 내러티브가 정확히 직전 스텝이다 — 의도된 동작). */
  chainNarrative: string[]
  /** 최근(≤3) 조상에서 과다 사용된 link_dimensions — "vocal_style(5), mood(3)"
   * 형태. 프롬프트 1줄 권고용(금지 아님). 수락된 픽 기준이라 verify 탈락분은
   * 안 보임 — 목적이 "사용자에게 보인 체인의 반복감 완화"라 accepted-only가 맞다. */
  chainAxisHint: string | null
  ancestorIds: number[]
}> {
  type AncestorRow = {
    id: number
    seedTrackId: string
    parentId: number | null
    userId: string
    lineageNotes: string | null
  }
  const chain: {
    id: number
    seedTrackId: string
    lineageNotes: string | null
  }[] = []
  let curId: number | null = parentCurationId
  let hops = 0
  while (curId !== null && hops < 50) {
    const row: AncestorRow[] = await db
      .select({
        id: curations.id,
        seedTrackId: curations.seedTrackId,
        parentId: curations.parentCurationId,
        userId: curations.userId,
        lineageNotes: curations.lineageNotes,
      })
      .from(curations)
      .where(eq(curations.id, curId))
      .limit(1)
    const r: AncestorRow | undefined = row[0]
    if (!r) break
    if (r.userId !== LOCAL_USER) break // security guard
    chain.unshift({
      id: r.id,
      seedTrackId: r.seedTrackId,
      lineageNotes: r.lineageNotes,
    })
    curId = r.parentId ?? null
    hops++
  }
  if (chain.length === 0) {
    return {
      chainArtistIds: new Set(),
      chainArtistNames: [],
      chainNarrative: [],
      chainAxisHint: null,
      ancestorIds: [],
    }
  }

  const curationIds = chain.map((c) => c.id)
  const seedTrackIds = chain.map((c) => c.seedTrackId)

  const [recArtistRows, seedArtistRows] = await Promise.all([
    db
      .select({
        artistId: tracks.artistId,
        curationId: curationTracks.curationId,
        linkDimensions: curationTracks.linkDimensions,
      })
      .from(curationTracks)
      .innerJoin(tracks, eq(curationTracks.trackId, tracks.id))
      .where(inArray(curationTracks.curationId, curationIds)),
    db
      .select({ id: tracks.id, artistId: tracks.artistId, name: tracks.name })
      .from(tracks)
      .where(inArray(tracks.id, seedTrackIds)),
  ])

  const seedRowMap = new Map(seedArtistRows.map((r) => [r.id, r]))
  const rootSeedArtistId =
    seedRowMap.get(chain[0].seedTrackId)?.artistId ?? null

  const chainArtistIds = new Set<string>()
  for (const r of recArtistRows) chainArtistIds.add(r.artistId)
  for (const seedTrackId of seedTrackIds) {
    const aid = seedRowMap.get(seedTrackId)?.artistId
    if (aid) chainArtistIds.add(aid)
  }
  if (rootSeedArtistId) chainArtistIds.delete(rootSeedArtistId)

  // Journey narrative: last (up to) 2 ancestors, "『seed』 → first sentence of
  // its lineage_notes" hard-truncated. Null/empty notes are skipped.
  const firstSentence = (s: string): string => {
    const line = s.split('\n')[0] ?? ''
    const m = line.match(/^.*?[.!?。…]/)
    const sent = (m ? m[0] : line).trim()
    return sent.length > 120 ? `${sent.slice(0, 117)}…` : sent
  }
  const chainNarrative = chain.slice(-2).flatMap((c) => {
    const seedName = seedRowMap.get(c.seedTrackId)?.name
    const notes = c.lineageNotes?.trim()
    return seedName && notes
      ? [`『${seedName}』 → ${firstSentence(notes)}`]
      : []
  })

  // Axis distribution over the recent (≤3) ancestors — same recency logic as
  // the narrative (short chains may include the root; intended). Only axes
  // used twice or more count as "overused"; top 3 shown.
  const recentIds = new Set(curationIds.slice(-3))
  const axisCount = new Map<string, number>()
  for (const r of recArtistRows) {
    if (!recentIds.has(r.curationId)) continue
    for (const d of r.linkDimensions) {
      axisCount.set(d, (axisCount.get(d) ?? 0) + 1)
    }
  }
  const overused = [...axisCount.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
  const chainAxisHint =
    overused.length > 0
      ? overused.map(([d, c]) => `${d}(${c})`).join(', ')
      : null

  // Names too: IDs are for the post-verify hard drop, names go into the
  // Sonnet prompt so it stops proposing chain artists in the first place
  // (each such proposal used to waste a recommendation slot). Every chain
  // artistId has an artists row (tracks.artist_id is a FK).
  const nameRows =
    chainArtistIds.size > 0
      ? await db
          .select({ name: artists.name })
          .from(artists)
          .where(inArray(artists.id, [...chainArtistIds]))
      : []
  const chainArtistNames = nameRows.map((r) => r.name)

  return {
    chainArtistIds,
    chainArtistNames,
    chainNarrative,
    chainAxisHint,
    ancestorIds: curationIds,
  }
}

// Mutable accumulator threaded through verify passes so a follow-up supplement
// pass dedupes/diversifies against everything the first pass already accepted.
type FilterState = {
  seenIds: Set<string>
  perCategoryArtist: Map<string, Set<string>>
  overallArtistCount: Map<string, number>
  /** 시드 발매 연도(0이면 미상 → 시간축 재분류 안 함) */
  seedYear: number
}

function newFilterState(seedTrackId: string, seedYear = 0): FilterState {
  return {
    seenIds: new Set<string>([seedTrackId]),
    perCategoryArtist: new Map(),
    overallArtistCount: new Map(),
    seedYear,
  }
}

// 카테고리 시간축 재분류 (2026-08-16, 집행): influence는 시드보다 앞, descendant는 뒤가 정의다.
// LLM이 시드보다 5년 먼저 나온 곡을 "후속"에 넣는 일이 실제로 있었다(#239: 2022 시드에
// offonoff "boy" 2017). Spotify 검증 연도(canonicalize 반영)로 방향이 틀린 카테고리는
// 시대 거리(±10년)에 따라 peer 또는 반대 방향 계보로 옮긴다. ±2년 슬랙은 원발매연도 오차·
// 리이슈 표기 대비. 어느 쪽 연도라도 모르면 손대지 않는다. LLM의 원래 카테고리는
// proposals[].category에 남고, 옮긴 결과는 reclassifiedTo에 남는다.
const TEMPORAL_SLACK_YEARS = 2
const TEMPORAL_ERA_YEARS = 10
function reclassifyByEra(cat: Category, year: number | null, seedYear: number): Category {
  if (!seedYear || year === null) return cat
  const d = year - seedYear
  // descendant는 슬랙 없이 엄격: 후보의 Spotify 연도가 시드보다 조금이라도 앞이면 원발매는 더 앞이라
  // "후속"일 수 없다(2026-08-16 #248/#249: 2025년 시드에 2024년 곡이 ±2 슬랙으로 후속에 남았다).
  // 슬랙은 influence 쪽에만 둔다 — 리이슈 연도로 뒤로 밀려 보이는 옛 곡을 구제하기 위한 것.
  if (cat === 'descendant' && d < 0) return Math.abs(d) <= TEMPORAL_ERA_YEARS ? 'peer' : 'influence'
  if (cat === 'influence' && d > TEMPORAL_SLACK_YEARS) return Math.abs(d) <= TEMPORAL_ERA_YEARS ? 'peer' : 'descendant'
  if (cat === 'peer' && Math.abs(d) > TEMPORAL_ERA_YEARS) return d < 0 ? 'influence' : 'descendant'
  return cat
}

// Cap concurrent Spotify verify searches. Promise.all over 7-12 recs used to
// fire them all at once (twice per curation when the supplement pass runs) —
// exactly the burst shape that trips 429s. 4 keeps the batch gentle while
// still finishing ~10 verifies in 3 waves.
const VERIFY_CONCURRENCY = 4
// One short backoff before retrying a verify whose *infrastructure* failed
// (429/5xx/timeout). Metadata mismatches never retry.
const VERIFY_INFRA_RETRY_DELAY_MS = 2_000

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Run `fn` over items with bounded concurrency, preserving result order. */
async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const i = next++
        if (i >= items.length) return
        results[i] = await fn(items[i])
      }
    }
  )
  await Promise.all(workers)
  return results
}

// Retryable = the Spotify call itself failed transiently (rate limit / 5xx /
// per-request timeout / network). Auth and 4xx errors are deterministic —
// retrying them just burns budget.
function isRetryableInfra(err: unknown): boolean {
  if (err instanceof SpotifyRateLimitError) return true
  if (err instanceof SpotifyServerError) return true
  if (err instanceof TypeError) return true // fetch network failure
  if (err instanceof DOMException) {
    return err.name === 'TimeoutError' || err.name === 'AbortError'
  }
  return false
}

type VerifyOutcome =
  | { llm: TrackRec; v: VerifiedTrack; canonicalized?: 'album' | 'year'; relaxed?: RelaxKind[] }
  | { llm: TrackRec; fail: SupplementVerifyFailure }
  | { llm: TrackRec; infra: true }

type FailSample = NonNullable<
  PipelineStatsV1['verify']['failSamples']
>[number]

/**
 * Verify a batch of LLM track recs against Spotify, then dedupe + diversify
 * against the shared `state` (which accumulates across passes). Returns the
 * accepted recs, the per-track verify failures (fed to the supplement prompt
 * so Sonnet can fix its metadata), and per-pass stats. `state` is mutated in
 * place.
 *
 * Infra failures (429/5xx/timeout) are retried once after a short backoff and
 * counted separately — a rate-limit burst must never read as "the LLM made
 * this track up".
 *
 * Dedupe drops: the seed itself, anything already accepted this curation, a
 * track the LLM proposed twice, and (on a digging-chain step) artists already
 * surfaced higher in the chain. Diversity caps: 1 per artist per category,
 * 2 per artist overall. No user library to exclude against in login-less mode.
 */
// Per-pass observability aggregates, persisted (merged across passes) into
// curations.pipeline_stats. Zero-initialized over the full key space so a new
// reason/category can't be silently missing from stored data.
type VerifyBreakdown = {
  failuresByReason: PipelineStatsV1['verify']['failuresByReason']
  byCategory: PipelineStatsV1['verify']['byCategory']
  canonicalized: { album: number; year: number }
  /** 완화 게이트별 통과 수(한 곡이 여러 게이트를 거치면 각각 +1) — verified에 포함됨 */
  relaxed: Record<RelaxKind, number>
}

function newVerifyBreakdown(): VerifyBreakdown {
  return {
    failuresByReason: Object.fromEntries(
      VERIFY_FAIL_REASONS.map((r) => [r, 0])
    ) as VerifyBreakdown['failuresByReason'],
    byCategory: Object.fromEntries(
      CATEGORIES.map((c) => [c, { proposed: 0, accepted: 0 }])
    ) as VerifyBreakdown['byCategory'],
    canonicalized: { album: 0, year: 0 },
    relaxed: Object.fromEntries(RELAX_KINDS.map((k) => [k, 0])) as Record<RelaxKind, number>,
  }
}

function mergeVerifyBreakdown(into: VerifyBreakdown, from: VerifyBreakdown) {
  for (const r of VERIFY_FAIL_REASONS) {
    into.failuresByReason[r] += from.failuresByReason[r]
  }
  for (const c of CATEGORIES) {
    into.byCategory[c].proposed += from.byCategory[c].proposed
    into.byCategory[c].accepted += from.byCategory[c].accepted
  }
  into.canonicalized.album += from.canonicalized.album
  into.canonicalized.year += from.canonicalized.year
  for (const k of RELAX_KINDS) into.relaxed[k] += from.relaxed[k]
}

/**
 * 보충 프롬프트 근거: 1차에서 제목/아티스트 단계에서 떨어진 곡의 아티스트별로 실제 Spotify
 * 곡 목록(인기순 상위 30)을 붙인다. Sonnet이 "Lucid"→"Lucid Dream", "파도"→"The Wave" 같은
 * 표기 차이를 실제 목록에서 골라 재제출하게 하는 장치(2026-08-16 검증 누락 분석 ⑤).
 * album/year 단계 실패는 에디션 선택이 대부분 살리므로 대상에서 뺀다. 실패해도 조용히 넘어간다.
 */
const CATALOG_MAX_ARTISTS = 6
const CATALOG_MIN_HEADROOM_MS = 20_000
async function attachArtistCatalogs(
  failures: SupplementVerifyFailure[],
  opts: { signal?: AbortSignal; deadlineMs?: number }
): Promise<void> {
  if (opts.deadlineMs !== undefined && opts.deadlineMs - Date.now() < CATALOG_MIN_HEADROOM_MS) return
  const targets = failures.filter((f) => f.reason === 'not_found' || f.reason === 'title_mismatch')
  const artistsSeen = new Map<string, SupplementVerifyFailure[]>()
  for (const f of targets) {
    const key = f.artist.trim().toLowerCase()
    const list = artistsSeen.get(key)
    if (list) list.push(f)
    else if (artistsSeen.size < CATALOG_MAX_ARTISTS) artistsSeen.set(key, [f])
  }
  if (artistsSeen.size === 0) return
  await Promise.all(
    [...artistsSeen.values()].map(async (group) => {
      const cat = await fetchArtistCatalog(group[0].artist, { signal: opts.signal, limit: 30 })
      if (!cat) return
      const catalog = { credit: cat.credit, tracks: cat.tracks.map((t) => ({ title: t.title, album: t.album, year: t.year })) }
      for (const f of group) f.catalog = catalog
    })
  )
}

async function verifyBatch(
  recs: TrackRec[],
  state: FilterState,
  chainArtistIds: Set<string>,
  signal?: AbortSignal,
  deadlineMs?: number,
  // failSamples의 pass 라벨 — 1차인지 보충 재검증인지 사후 분석에서 구분.
  pass: 'first' | 'supplement' = 'first'
): Promise<{
  accepted: RecWithVerified[]
  failures: SupplementVerifyFailure[]
  failSamples: FailSample[]
  breakdown: VerifyBreakdown
  /** 제안 전수의 처리 결과 (LLM 순서). accepted는 status 'shown'으로 시작하며
   * kinship 선별이 잉여분을 'surplus'로 바꾼다. */
  outcomes: ProposalOutcome[]
  proposed: number
  verified: number
  droppedAsDuplicate: number
  droppedByDiversity: number
  droppedByInfra: number
  /** 시간축 재분류된 수(reclassifyByEra) */
  temporalReclassified: number
}> {
  const outcomes = await mapPool(
    recs,
    VERIFY_CONCURRENCY,
    async (t): Promise<VerifyOutcome> => {
      // 1차 표기로 실패(not_found/title/artist 계열)하면 LLM이 준 대체 표기(artist_alt/track_alt)로
      // 최대 3회 더 찾는다 — 한국 카탈로그의 로마자 표기 차이로 멀쩡한 곡이 not_found로 떨어지던 문제
      // (2026-08-16 #247: 이소라/장필순/검정치마/이날치 전부 탈락). 검증 규칙 자체(정확 일치)는 그대로다.
      const alts: { artist: string; track: string }[] = []
      if (t.artist_alt) alts.push({ artist: t.artist_alt, track: t.track })
      if (t.track_alt) alts.push({ artist: t.artist, track: t.track_alt })
      if (t.artist_alt && t.track_alt) alts.push({ artist: t.artist_alt, track: t.track_alt })
      const attempt = async () => {
        const first = await verifyTrack(
          { artist: t.artist, track: t.track, album: t.album, year: t.year },
          { signal, deadlineMs }
        )
        if (first.ok || alts.length === 0) return first
        if (first.reason !== 'not_found' && first.reason !== 'title_mismatch') return first
        for (const alt of alts) {
          if (signal?.aborted) break
          if (deadlineMs !== undefined && deadlineMs - Date.now() < 15_000) break
          const r = await verifyTrack({ artist: alt.artist, track: alt.track, album: t.album, year: t.year }, { signal, deadlineMs })
          if (r.ok) {
            console.log(`[verify] alt 표기로 통과: ${t.artist} — ${t.track} → ${alt.artist} — ${alt.track}`)
            return r
          }
        }
        return first
      }
      const asFail = (r: {
        reason: SupplementVerifyFailure['reason']
        nearest?: SupplementVerifyFailure['nearest']
      }): VerifyOutcome => ({
        llm: t,
        fail: {
          artist: t.artist,
          track: t.track,
          reason: r.reason,
          nearest: r.nearest,
        },
      })
      try {
        const r = await attempt()
        return r.ok
          ? { llm: t, v: r.track, canonicalized: r.canonicalized, relaxed: r.relaxed }
          : asFail(r)
      } catch (err) {
        // Auth failure is systemic (bad credentials) — every track would
        // "infra-drop" and the curation would masquerade as all_dropped.
        // Fail the whole curation honestly instead (caught as `unknown`).
        if (err instanceof SpotifyAuthError) throw err
        // A 4xx is deterministic for this one query (e.g. a track title that
        // breaks the field-filter syntax) — retrying won't help, but it's not
        // a Spotify outage either. Treat as "couldn't verify this track" so
        // the supplement gets a chance to replace it.
        if (err instanceof SpotifyClientError) {
          return asFail({ reason: 'not_found' })
        }
        // A full retry can cost up to another multi-tier verify — only spend
        // it when the budget clearly allows (15s = backoff + one worst-case
        // request + slack).
        const retryRunway =
          deadlineMs === undefined || deadlineMs - Date.now() > 15_000
        if (!signal?.aborted && retryRunway && isRetryableInfra(err)) {
          await sleep(VERIFY_INFRA_RETRY_DELAY_MS)
          if (!signal?.aborted) {
            try {
              const r = await attempt()
              return r.ok
                ? { llm: t, v: r.track, canonicalized: r.canonicalized, relaxed: r.relaxed }
                : asFail(r)
            } catch {
              // fall through to infra
            }
          }
        }
        return { llm: t, infra: true }
      }
    }
  )

  const verified = outcomes.filter(
    (o): o is { llm: TrackRec; v: VerifiedTrack } => 'v' in o
  )
  const failures = outcomes.flatMap((o) => ('fail' in o ? [o.fail] : []))
  // 탈락 표본: 주장 튜플(LLM 원문) + 사유 + 최근접 — pipeline_stats로 영속.
  const failSamples: FailSample[] = outcomes.flatMap((o) =>
    'fail' in o
      ? [
          {
            pass,
            category: o.llm.category,
            artist: o.llm.artist,
            track: o.llm.track,
            album: o.llm.album,
            year: o.llm.year,
            reason: o.fail.reason,
            ...(o.fail.nearest ? { nearest: o.fail.nearest } : {}),
          },
        ]
      : []
  )
  const droppedByInfra = outcomes.filter((o) => 'infra' in o).length

  const breakdown = newVerifyBreakdown()
  for (const t of recs) breakdown.byCategory[t.category].proposed++
  for (const f of failures) breakdown.failuresByReason[f.reason]++
  for (const o of outcomes) {
    if ('v' in o && o.canonicalized) breakdown.canonicalized[o.canonicalized]++
    if ('v' in o && o.relaxed) {
      for (const k of o.relaxed) breakdown.relaxed[k]++
      console.log(
        `[verify] relaxed(${o.relaxed.join(',')}): ${o.llm.artist} — ${o.llm.track} (${o.llm.album} ${o.llm.year}) → ${o.v.artistName} — "${o.v.name}" | ${o.v.album} ${o.v.year ?? '?'}`
      )
    }
  }

  const accepted: RecWithVerified[] = []
  let droppedAsDuplicate = 0
  let droppedByDiversity = 0
  let temporalReclassified = 0
  // 제안 전수의 처리 결과 — LLM 순서 보존. verify 실패/infra는 여기서 확정,
  // 통과분은 아래 dedupe/diversity 루프에서 확정된다.
  const proposalOutcomes: ProposalOutcome[] = []
  const baseOutcome = (t: TrackRec) => ({
    pass,
    category: t.category,
    artist: t.artist,
    track: t.track,
    fit: t.fit,
    ...(t.kinship_rank !== undefined ? { rank: t.kinship_rank } : {}),
    ...(t.progression ? { progression: t.progression } : {}),
    ...(t.shared_archetype ? { sharedArchetype: t.shared_archetype } : {}),
  })
  const outcomeByLlm = new Map<TrackRec, ProposalOutcome>()
  for (const o of outcomes) {
    let po: ProposalOutcome
    if ('fail' in o) {
      po = { ...baseOutcome(o.llm), status: 'verify_failed', reason: o.fail.reason }
    } else if ('infra' in o) {
      po = { ...baseOutcome(o.llm), status: 'infra' }
    } else {
      // placeholder — 아래 루프에서 shown/duplicate/diversity로 확정
      po = { ...baseOutcome(o.llm), status: 'shown', trackId: o.v.id }
    }
    outcomeByLlm.set(o.llm, po)
    proposalOutcomes.push(po)
  }

  for (const r of verified) {
    const po = outcomeByLlm.get(r.llm)
    // Chain exclusion checks EVERY credit, not just the matched one — a
    // collab whose first credit is a chain artist must not sneak back in
    // under its second credit's name. Diversity caps below stay on the
    // matched credit (the artist the LLM meant).
    const inChain = r.v.allArtistIds.some((id) => chainArtistIds.has(id))
    if (state.seenIds.has(r.v.id) || inChain) {
      droppedAsDuplicate++
      if (po) po.status = 'duplicate'
      continue
    }
    const cat = reclassifyByEra(r.llm.category, r.v.year, state.seedYear)
    if (cat !== r.llm.category) {
      temporalReclassified++
      if (po) po.reclassifiedTo = cat
      console.log(`[audit] temporal: ${r.v.artistName} — ${r.v.name} (${r.v.year}) ${r.llm.category}→${cat} (seed ${state.seedYear})`)
    }
    const artistId = r.v.artistId
    const inCat = state.perCategoryArtist.get(cat) ?? new Set<string>()
    const overall = state.overallArtistCount.get(artistId) ?? 0
    if (inCat.has(artistId) || overall >= 2) {
      droppedByDiversity++
      if (po) po.status = 'diversity'
      continue
    }
    state.seenIds.add(r.v.id)
    inCat.add(artistId)
    state.perCategoryArtist.set(cat, inCat)
    state.overallArtistCount.set(artistId, overall + 1)
    breakdown.byCategory[cat].accepted++
    accepted.push({
      category: cat,
      artistId,
      artistName: r.v.artistName,
      trackId: r.v.id,
      trackName: r.v.name,
      album: r.v.album,
      year: r.v.year,
      spotifyUrl: r.v.spotifyUrl,
      previewUrl: r.v.previewUrl,
      coverUrl: r.v.coverUrl,
      sonic_link: r.llm.sonic_link,
      link_dimensions: r.llm.link_dimensions,
      fit: r.llm.fit,
      kinshipRank: r.llm.kinship_rank ?? null,
    })
  }

  return {
    accepted,
    failures,
    failSamples,
    breakdown,
    outcomes: proposalOutcomes,
    proposed: recs.length,
    verified: verified.length,
    droppedAsDuplicate,
    droppedByDiversity,
    droppedByInfra,
    temporalReclassified,
  }
}

// Categories we top up when verify leaves them BELOW their schema floor (not
// just at zero — see verifyAndFilter). `want` mirrors KinshipResponseSchema's
// per-category floor so a curation never ships under it:
//   - influence anchors the lineage
//   - descendant is the seed's forward generation (was previously not topped
//     up at all, which let it ship at 0)
//   - kinship is the whole product and the one most often thinned by verify
//     drops landing it at 1 (under its floor of 2) — the case the old
//     `=== 0` trigger silently missed.
// peer is excluded as a STANDALONE trigger only: a thin peer isn't worth a
// second round-trip. But when the core categories already force a supplement
// call, peer's shortfall piggybacks on it for free (see verifyAndFilter).
// `want` here must stay in lockstep with the zod floor.
const SUPPLEMENT_TARGET_CATEGORIES: { category: Category; want: number }[] = [
  { category: 'influence', want: 2 },
  { category: 'descendant', want: 1 },
  { category: 'kinship', want: 2 },
  // peer는 "얇음"(1)은 단독 트리거가 아니지만 "없음"(0)은 눈에 띄는 구멍이라 1곡은 채운다
  // (2026-08-16: 입춘 #216/#237이 peer 0으로 나갔다). 2까지 채우는 건 아래 piggyback.
  { category: 'peer', want: 1 },
]
// peer's zod floor — used only for the piggyback top-up above.
const PEER_FLOOR = 2

// kinship 후보 풀에서 사용자에게 노출하는 최대 곡 수. Sonnet은 6~7 후보를
// fit(0~10)과 함께 내고(lib/kinship.ts KINSHIP_POOL_MIN), 검증·중복·다양성을
// 통과한 것 중 fit 상위 이 수만 남긴다. 노출 floor(2)는
// SUPPLEMENT_TARGET_CATEGORIES.kinship.want가 그대로 본다.
// 3인 이유: "강한 픽 몇 곡이 길고 약한 목록보다 낫다"는 제품 판단(docs
// kinship-prompt 최소 개수 완화 이력)과, kinship이 핵심 카테고리라 2로 잘라
// 발견의 폭을 좁히지 않으려는 절충.
const KINSHIP_SHOWN_MAX = 3

// 판정 콜을 시작하려면 하드캡까지 이만큼은 남아 있어야 한다. 실측 판정 p50 ≈ 9s라 12s만 남아도
// 돌릴 수 있고, 남은 시간이 15s+4s보다 짧으면 콜 캡을 (남은 시간 - 4s)로 줄여서 돈다 — Phase B가
// 기본 on이 되면서 보충 발동이 늘어 예전 게이트(20s)로는 판정이 자주 빠졌다(2026-08-16 #235).
const KINSHIP_JUDGE_MIN_HEADROOM_MS = 25_000 // 2026-08-16: Opus 5·전 카테고리 후보(~15곡)라 최소 25s
const KINSHIP_JUDGE_SLACK_MS = 4_000
// weak_leap kinship 후보를 peer/descendant/influence로 재귀속시키는 판정 fit 하한.
const KINSHIP_REHOME_MIN_FIT = 6

/**
 * kinship 후보 풀 → 노출 선별. accepted(검증+중복+다양성 통과) kinship을
 * ① Phase B weak_leap 아님 ② **판정 fit**(별도 blind 채점 콜, lib/kinshipJudge.ts;
 * 판정이 없거나 그 곡을 모른다고 했으면 생성 fit으로 폴백) 내림차순
 * ③ kinship_rank 오름차순 ④ 생성 fit 내림차순으로 정렬해 상위 KINSHIP_SHOWN_MAX만
 * 남기고, 나머지는 surplus로 뺀다.
 *
 * 왜 판정을 1차 키로 두나(2026-08-15 실측): 생성 콜 안의 fit·kinship_rank는
 * 회상 순서와 거의 일치했다(rank 1,2,3 ≈ 떠오른 순서). "먼저 떠오른 대표곡"이
 * 그대로 1위가 되는 구멍은 생성 콜 안에서는 안 닫히고, 같은 모델이라도 평가
 * 모드(blind 채점)에서는 변별력이 생겼다. rank/fit은 판정이 실패했을 때의 폴백이자
 * 동점 처리다. Phase B(LEAP_PHASE_B=1)로 weak_leap 판정된 픽은 잉여 후보가 있으면
 * 뒤로 밀린다 — 약도약을 보충 콜로 메우기 전에 풀 안에서 먼저 대체하는 것.
 * kinship 이외 카테고리는 원래 순서 그대로. 반환 recs에서 kinship은 선별 순으로
 * 정렬돼 있어 saveCuration의 position 0이 곧 1위다.
 */
function selectKinshipByFit(
  recs: RecWithVerified[],
  weakTrackIds: Set<string>,
  judged?: Map<string, JudgeVerdict>
): { recs: RecWithVerified[]; shown: RecWithVerified[]; surplus: RecWithVerified[] } {
  const others = recs.filter((r) => r.category !== 'kinship')
  const kin = recs.filter((r) => r.category === 'kinship')
  // 판정 fit: 판정이 있고 그 곡을 안다고 했을 때만(null = 미판정/모름). 미판정 곡은
  // 생성 fit으로 *대체*하지 않고 판정된 곡 뒤의 별도 티어로 둔다 — 생성 fit(자기신고,
  // 7~9에 몰림)과 판정 fit(더 엄격)은 척도가 달라 섞으면 "모르는 곡일수록 위로" 가는
  // 역인센티브가 생긴다(2026-08-16 각도3 S1; DB에선 아직 0회 도달).
  const score = (r: RecWithVerified): number | null => {
    const v = judged?.get(r.trackId)
    return v && v.known ? v.fit : null
  }
  const ranked = [...kin].sort((a, b) => {
    const wa = weakTrackIds.has(a.trackId) ? 1 : 0
    const wb = weakTrackIds.has(b.trackId) ? 1 : 0
    if (wa !== wb) return wa - wb
    if (judged) {
      const sa = score(a)
      const sb = score(b)
      if (sa !== null && sb !== null && sa !== sb) return sb - sa
      if ((sa === null) !== (sb === null)) return sa === null ? 1 : -1
      // 판정 fit 동점: 시드 원형을 더 많이 공유하는 곡 먼저(2026-08-16 — "조건을 더 많이 만족하는 곡이 좋다").
      const ca = judged.get(a.trackId)?.sharedCount ?? -1
      const cb = judged.get(b.trackId)?.sharedCount ?? -1
      if (ca !== cb) return cb - ca
    }
    const ra = a.kinshipRank ?? Number.POSITIVE_INFINITY
    const rb = b.kinshipRank ?? Number.POSITIVE_INFINITY
    if (ra !== rb) return ra - rb
    return b.fit - a.fit
  })
  // 노출 소프트 플로어(2026-08-16 #241): 판정 fit ≤4는 판정 기준상 "이름 붙일 원형이 없는 정조 픽"이다.
  // 그런 곡은 상위 후보가 2곡 이상 남을 때만 뺀다 — "강한 픽 몇 곡이 길고 약한 목록보다 낫다"(CLAUDE.md)
  // 이지, 칸을 비우는 게 목적은 아니다. 미판정 곡은 건드리지 않는다.
  const strong = ranked.filter((r) => {
    const s = score(r)
    return s === null || s >= KINSHIP_JUDGE_MIN_FIT_SHOWN
  })
  const pool = strong.length >= 2 ? strong : ranked
  const shown = pool.slice(0, KINSHIP_SHOWN_MAX)
  const shownIds = new Set(shown.map((r) => r.trackId))
  const surplus = ranked.filter((r) => !shownIds.has(r.trackId))
  return { recs: [...others, ...shown], shown, surplus }
}
const KINSHIP_JUDGE_MIN_FIT_SHOWN = 5

/**
 * Run first-pass verify, then — if a high-value category came back empty —
 * one supplement Sonnet call to refill it, re-verified against the same state.
 * The supplement is best-effort: if it times out or finds nothing, we ship the
 * first-pass result. Returns the merged recs + combined stats.
 */
// Headroom the supplement pass needs before the curator hard cap (100s): its
// own 30s Sonnet budget + ~8s to re-verify the returned tracks on Spotify. If
// less than this remains we skip the supplement and ship the first pass — a
// curation missing one category beats a timeout that loses everything.
const SUPPLEMENT_MIN_HEADROOM_MS = 62_000 // 보충 콜 50s + 재검증 ~10s + 슬랙

type VerifyAndFilterResult = {
  recs: RecWithVerified[]
  proposedByLLM: number
  verifiedOnSpotify: number
  droppedAsDuplicate: number
  droppedByDiversity: number
  droppedByInfra: number
  supplemented: boolean
  /** Observability detail persisted into curations.pipeline_stats — the flat
   * fields above stay the (unchanged) API contract. */
  pipeline: {
    verify: PipelineStatsV1['verify']
    supplement: PipelineStatsV1['supplement']
    /** LEAP_PHASE_B=1일 때만: 1차 verify 직후 감사 결과 (플래그 off면 감사가
     * runCurationInner의 최종 recs 단계에서 돌므로 여기 없음). */
    leap?: PipelineStatsV1['leap']
    phaseB?: PipelineStatsV1['phaseB']
    /** 시간축 재분류(reclassifyByEra) 건수 — categoryTemporalAudit.reclassified로 저장 */
    temporalReclassified?: number
    /** 제안 전수 처리 결과 + kinship 풀 선별 요약 (wrapper가 채움) */
    proposals?: PipelineStatsV1['proposals']
    kinshipPool?: PipelineStatsV1['kinshipPool']
    lineagePool?: PipelineStatsV1['lineagePool']
  }
  /** verifyAndFilter 내부 단계 분해 — timings의 optional 키로 저장된다. */
  timingBreakdown: {
    verifyFirst: number
    supplementSonnet?: number
    supplementVerify?: number
  }
}

/**
 * verify → (보충) → kinship 풀 선별. core가 검증·보충까지 끝낸 accepted 전량을
 * 돌려주면 여기서 kinship을 fit 순으로 KINSHIP_SHOWN_MAX곡만 남기고, 제안 전수의
 * 처리 결과(proposals)와 풀 요약(kinshipPool)을 pipeline_stats 재료로 붙인다.
 * 보충 deficit 판단은 선별 *이전*의 accepted 기준(core 내부) — 풀이 노출 floor(2)
 * 아래로 떨어졌을 때만 보충 콜이 나간다.
 */
async function verifyAndFilter(
  llm: KinshipResponse,
  ctx: SeedContext,
  seedTrackId: string,
  chainArtistIds: Set<string>,
  deadlineMs: number,
  signal?: AbortSignal,
  ledger?: UsageLedger
): Promise<VerifyAndFilterResult> {
  const core = await verifyAndFilterCore(
    llm,
    ctx,
    seedTrackId,
    chainArtistIds,
    deadlineMs,
    signal,
    ledger
  )
  const { outcomes, weakTrackIds, ...rest } = core

  // 판정 콜: 검증 통과 후보가 2곡 이상이면 돈다(순서를 정할 게 있으면 — 예전엔 노출 상한(3)을
  // 넘을 때만 돌아, 정확히 3곡이면 회상 순서 그대로 나갔다: 2026-08-16 각도3 S6).
  // 2026-08-16부터 **전 카테고리** 후보를 한 콜에 채점한다: kinship은 원형 공유, influence/peer/
  // descendant는 계보 적합도(lib/kinshipJudge.ts) — 풀을 넓힌 뒤 카테고리별 상위만 노출하기 위해.
  // 헤드룸이 남아 있을 때만. best-effort — 실패하면 rank/fit로 폴백하고 status만 남긴다.
  let judged: Map<string, JudgeVerdict> | undefined
  let judge: NonNullable<PipelineStatsV1['kinshipPool']>['judge']
  if (rest.recs.length < 2) {
    judge = { status: 'not_needed', ms: 0 }
  } else if (process.env.KINSHIP_JUDGE === '0') {
    // A/B용 스위치(벤치): 판정 없이 rank/생성 fit로만 선별. 프로덕션 기본은 판정 on.
    judge = { status: 'disabled', ms: 0 }
  } else {
    const remaining = deadlineMs - Date.now()
    if (signal?.aborted || remaining < KINSHIP_JUDGE_MIN_HEADROOM_MS) {
      judge = { status: 'skipped', ms: 0 }
      console.log(
        `[judge] skipped — ${signal?.aborted ? 'aborted' : `only ${remaining}ms left`}`
      )
    } else {
      const res = await judgeKinshipFit({
        ctx,
        ledger,
        timeoutMs: Math.min(KINSHIP_JUDGE_TIMEOUT_MS, remaining - KINSHIP_JUDGE_SLACK_MS),
        candidates: rest.recs.map((r) => ({
          id: r.trackId,
          category: r.category,
          artist: r.artistName,
          track: r.trackName,
          album: r.album,
          year: r.year,
        })),
        signal,
      })
      if (res.status === 'ok') {
        judged = res.verdicts
        judge = { status: 'ok', ms: res.ms, coverage: res.coverage }
      } else {
        judge = { status: res.status, ms: res.ms }
      }
    }
  }

  const sel = selectKinshipByFit(rest.recs, weakTrackIds, judged)
  // 재귀속(Phase B1, 2026-08-16 #241): 시드와 같은 장르·같은 시대라 kinship에서 뒤로 밀린(weak_leap)
  // 후보가 판정 fit ≥6이면 "kinship이 아닌 것"이지 "나쁜 곡"이 아니다 — GIVĒON "Heartbreak
  // Anniversary"(판정 9, 공유 원형 4)가 surplus로 버려지고 판정 4짜리 정조 픽이 노출됐다. 그런 곡은
  // 발매 연도 방향대로 descendant(+3년 이상)/influence(-3년 이하)/peer로 옮겨 노출한다.
  // 카테고리는 바뀌지만 sonic_link 본문은 그대로(원형 공유 서술이라 어느 칸에서도 읽힌다).
  const rehomed: RecWithVerified[] = []
  const rehomedTo = new Map<string, Category>()
  for (const r of sel.surplus) {
    if (!weakTrackIds.has(r.trackId)) continue
    const v = judged?.get(r.trackId)
    if (!v || !v.known || v.fit < KINSHIP_REHOME_MIN_FIT) continue
    const seedYear = ctx.track.year
    const d = r.year !== null && seedYear > 0 ? r.year - seedYear : 0
    const target: Category = d >= 3 ? 'descendant' : d <= -3 ? 'influence' : 'peer'
    rehomed.push({ ...r, category: target })
    rehomedTo.set(r.trackId, target)
  }
  if (rehomed.length > 0) {
    sel.recs.push(...rehomed)
    sel.surplus = sel.surplus.filter((r) => !rehomedTo.has(r.trackId))
    console.log(`[curate] rehomed ${rehomed.length} weak-leap kinship pick(s): ${rehomed.map((r) => `${r.artistName} — ${r.trackName} → ${r.category}`).join(' | ')}`)
  }
  // 계보 카테고리 선별(2026-08-16): influence/peer/descendant도 판정 fit 순으로 카테고리 상한(3/3/2)만
  // 노출하고 나머지는 surplus. 재귀속된 kinship 픽도 새 카테고리 안에서 같이 경쟁한다.
  const lin = selectLineageByJudge(sel.recs, judged)
  sel.recs = lin.recs
  sel.surplus = [...sel.surplus, ...lin.surplus]
  const surplusIds = new Set(sel.surplus.map((r) => r.trackId))
  for (const o of outcomes) {
    // 'shown'(수락)인 것만 surplus로 뒤집는다 — duplicate/diversity로 확정된 제안도
    // trackId를 갖고 있어 예전엔 같은 곡의 첫 제안이 surplus로 밀리면 덩달아
    // surplus로 덮였다(2026-08-16 각도3 S7).
    if (o.trackId && o.status === 'shown' && surplusIds.has(o.trackId)) o.status = 'surplus'
    if (o.trackId && rehomedTo.has(o.trackId)) o.reclassifiedTo = rehomedTo.get(o.trackId)
  }
  const kinProposed = outcomes.filter((o) => o.category === 'kinship').length
  const kinWithProgression = outcomes.filter((o) => o.category === 'kinship' && !!o.progression).length
  const kinshipPool: PipelineStatsV1['kinshipPool'] = {
    proposed: kinProposed,
    // 규칙 ②(dossier 장치가 있으면 후보 ≥2곡이 그 장치를 쓰고 progression을 적는다) 관측용
    withProgression: kinWithProgression,
    dossierDevice: !!ctx.dossier && /장치:/.test(ctx.dossier),
    verified: sel.shown.length + sel.surplus.length + rehomed.length,
    ...(rehomed.length ? { rehomed: rehomed.length } : {}),
    shown: sel.shown.length,
    surplus: sel.surplus.length,
    fitShown: sel.shown.map((r) => r.fit),
    fitSurplus: sel.surplus.map((r) => r.fit),
    ...(judge
      ? {
          judge: {
            ...judge,
            ...(judged
              ? {
                  fitJudgeShown: sel.shown.map((r) => {
                    const v = judged.get(r.trackId)
                    return v && v.known ? v.fit : null
                  }),
                  fitJudgeSurplus: sel.surplus.map((r) => {
                    const v = judged.get(r.trackId)
                    return v && v.known ? v.fit : null
                  }),
                }
              : {}),
          },
        }
      : {}),
  }
  if (sel.surplus.length > 0) {
    console.log(
      `[curate] kinship pool: ${kinProposed} proposed → ${kinshipPool.verified} verified → ${sel.shown.length} shown (gen fit ${kinshipPool.fitShown.join('/')}${kinshipPool.judge?.fitJudgeShown ? ` / judge ${kinshipPool.judge.fitJudgeShown.map((x) => x ?? '?').join('/')}` : ''}), surplus gen fit ${kinshipPool.fitSurplus.join('/')}${kinshipPool.judge?.fitJudgeSurplus ? ` / judge ${kinshipPool.judge.fitJudgeSurplus.map((x) => x ?? '?').join('/')}` : ''}`
    )
  }
  // 저장용 proposals: trackId(내부 링크 키)는 뺀다. 40캡 — 1차 최대 15 + 보충
  // 최대 ~7이라 캡에 걸릴 일은 없지만 jsonb 크기 상한을 명시해 둔다.
  const proposals: PipelineStatsV1['proposals'] = outcomes.slice(0, 40).map((o) => ({
    pass: o.pass,
    category: o.category,
    artist: o.artist,
    track: o.track,
    ...(o.fit !== undefined ? { fit: o.fit } : {}),
    ...(o.rank !== undefined ? { rank: o.rank } : {}),
    ...(o.progression ? { progression: o.progression } : {}),
    ...(o.sharedArchetype ? { sharedArchetype: o.sharedArchetype } : {}),
    ...(() => {
      const v = o.trackId ? judged?.get(o.trackId) : undefined
      if (!v || !v.known) return {}
      return {
        fitJudge: v.fit,
        ...(v.archetype ? { archetypeJudge: v.archetype } : {}),
        ...(v.sharedCount !== undefined ? { sharedCountJudge: v.sharedCount } : {}),
      }
    })(),
    status: o.status,
    ...(o.reason ? { reason: o.reason } : {}),
  }))
  return {
    ...rest,
    recs: sel.recs,
    pipeline: { ...rest.pipeline, proposals, kinshipPool, lineagePool: lin.stats },
  }
}

// 계보 카테고리 노출 상한 — 생성 콜이 influence 3 / peer 3 / descendant 2를 목표로 내고(kinship.ts §2),
// 판정 fit 순으로 이 수까지만 노출한다. floor(2/2/1) 이상이라 보충 트리거와 충돌하지 않는다.
const LINEAGE_SHOWN_MAX: Record<'influence' | 'peer' | 'descendant', number> = {
  influence: 3,
  peer: 3,
  descendant: 2,
}
// 계보 판정 소프트 플로어: 판정 fit ≤3(시대 방향이 틀리거나 근거 없음)은 floor를 지키는 한 숨긴다.
const LINEAGE_JUDGE_MIN_FIT_SHOWN = 4

/**
 * influence/peer/descendant를 판정 fit(known만) 내림차순 → 생성 fit 내림차순 → 원래 순서로 정렬해
 * 카테고리 상한까지 노출, 나머지는 surplus. 판정이 없으면(실패/스킵) 생성 순서 그대로 상한만 적용한다.
 */
function selectLineageByJudge(
  recs: RecWithVerified[],
  judged?: Map<string, JudgeVerdict>
): {
  recs: RecWithVerified[]
  surplus: RecWithVerified[]
  stats: NonNullable<PipelineStatsV1['lineagePool']>
} {
  const score = (r: RecWithVerified): number | null => {
    const v = judged?.get(r.trackId)
    return v && v.known ? v.fit : null
  }
  const out: RecWithVerified[] = []
  const surplus: RecWithVerified[] = []
  const stats = {} as NonNullable<PipelineStatsV1['lineagePool']>
  const kin = recs.filter((r) => r.category === 'kinship')
  for (const cat of ['influence', 'peer', 'descendant'] as const) {
    const list = recs.filter((r) => r.category === cat)
    const ranked = [...list].sort((a, b) => {
      const sa = score(a)
      const sb = score(b)
      if (sa !== null && sb !== null && sa !== sb) return sb - sa
      if ((sa === null) !== (sb === null)) return sa === null ? 1 : -1
      return b.fit - a.fit
    })
    const floor = CATEGORY_FLOORS[cat]
    const strong = ranked.filter((r) => {
      const s = score(r)
      return s === null || s >= LINEAGE_JUDGE_MIN_FIT_SHOWN
    })
    const pool = strong.length >= floor ? strong : ranked
    const shown = pool.slice(0, LINEAGE_SHOWN_MAX[cat])
    const shownIds = new Set(shown.map((r) => r.trackId))
    const rest = ranked.filter((r) => !shownIds.has(r.trackId))
    out.push(...shown)
    surplus.push(...rest)
    stats[cat] = {
      verified: list.length,
      shown: shown.length,
      surplus: rest.length,
      fitJudgeShown: shown.map(score),
      fitJudgeSurplus: rest.map(score),
    }
    if (rest.length > 0) {
      console.log(
        `[curate] ${cat} pool: ${list.length} verified → ${shown.length} shown (judge ${shown.map((r) => score(r) ?? '?').join('/')}), surplus judge ${rest.map((r) => score(r) ?? '?').join('/')}`
      )
    }
  }
  return { recs: [...out, ...kin], surplus, stats }
}

async function verifyAndFilterCore(
  llm: KinshipResponse,
  ctx: SeedContext,
  seedTrackId: string,
  chainArtistIds: Set<string>,
  deadlineMs: number,
  signal?: AbortSignal,
  ledger?: UsageLedger
): Promise<
  VerifyAndFilterResult & {
    outcomes: ProposalOutcome[]
    weakTrackIds: Set<string>
  }
> {
  const state = newFilterState(seedTrackId, ctx.track.year)
  const tFirst = Date.now()
  const first = await verifyBatch(
    llm.tracks,
    state,
    chainArtistIds,
    signal,
    deadlineMs,
    'first'
  )
  const timingBreakdown: {
    verifyFirst: number
    supplementSonnet?: number
    supplementVerify?: number
  } = { verifyFirst: Date.now() - tFirst }
  const failSamplesAll: FailSample[] = [...first.failSamples]
  const outcomesAll: ProposalOutcome[] = [...first.outcomes]
  const recs = [...first.accepted]
  const stats = {
    proposedByLLM: first.proposed,
    verifiedOnSpotify: first.verified,
    droppedAsDuplicate: first.droppedAsDuplicate,
    droppedByDiversity: first.droppedByDiversity,
    droppedByInfra: first.droppedByInfra,
    supplemented: false,
  }
  // Mutated in place if a supplement pass merges in.
  const breakdown = first.breakdown
  let firstPassLeap: PipelineStatsV1['leap']
  let phaseB: PipelineStatsV1['phaseB']
  let temporalReclassified = first.temporalReclassified
  const mkPipeline = (supplement: PipelineStatsV1['supplement']) => ({
    temporalReclassified,
    verify: {
      proposed: stats.proposedByLLM,
      verified: stats.verifiedOnSpotify,
      failuresByReason: breakdown.failuresByReason,
      droppedAsDuplicate: stats.droppedAsDuplicate,
      droppedByDiversity: stats.droppedByDiversity,
      droppedByInfra: stats.droppedByInfra,
      byCategory: breakdown.byCategory,
      canonicalized: breakdown.canonicalized,
      relaxed: breakdown.relaxed,
      ...(failSamplesAll.length > 0
        ? { failSamples: failSamplesAll.slice(0, 12) }
        : {}),
    },
    supplement,
    ...(firstPassLeap ? { leap: firstPassLeap } : {}),
    ...(phaseB ? { phaseB } : {}),
  })

  // leap Phase B(B0): 1차 verify 직후 kinship 픽을 감사해 weak_leap을
  // floor 계산에서만 제외한다(픽 유지 — 비파괴). 감사 실패/타임아웃/스킵이면
  // 제외 없이 기존 계산으로 진행 (ok verdicts만 집행 근거).
  // 총곡수 정책: 캡 없음 — B0의 추가분은 kinship floor(2)로 유계 (docs §7.5).
  const weakTrackIds = new Set<string>()
  const weakLeapNotes: string[] = []
  if (isLeapPhaseBEnabled()) {
    firstPassLeap = await runLeapAudit({
      seedYear: ctx.track.year,
      seedVocab: [
        ...ctx.spotifyGenres,
        ...ctx.lastfmTrackTags,
        ...ctx.lastfmArtistTags,
      ],
      picks: recs.filter((r) => r.category === 'kinship'),
      headroomMs: deadlineMs - Date.now(),
      minHeadroomMs: PHASE_B_AUDIT_MIN_HEADROOM_MS,
      signal,
    })
    if (firstPassLeap?.status === 'ok') {
      for (const v of firstPassLeap.verdicts ?? []) {
        if (v.verdict === 'weak_leap') {
          weakTrackIds.add(v.trackId)
          weakLeapNotes.push(`${v.artistName} — ${v.trackName}`)
        }
      }
      if (weakTrackIds.size > 0) {
        phaseB = { weakExcluded: weakTrackIds.size, supplementAudited: false }
        console.log(
          `[leap] phase-b: ${weakTrackIds.size} weak kinship pick(s) excluded from floor`
        )
      }
    }
  }

  // Which high-value categories ended up BELOW their floor after verify?
  // (Not just empty: a kinship that landed 1 verified track is still under
  // its floor of 2 and must be topped up — the old `=== 0` check missed this
  // and let under-floor curations ship.) `want` carries how many MORE we need.
  // B0에서는 weak_leap 픽이 kinship 유효 수에서 빠진다 (픽 자체는 recs에 유지).
  const countByCat = (cat: Category) =>
    recs.filter(
      (r) =>
        r.category === cat &&
        !(cat === 'kinship' && weakTrackIds.has(r.trackId))
    ).length
  // 최근 시드(올해·작년)는 후속이 사실상 없으므로 descendant 결핍으로 보충을 부르지 않는다(lib/kinship.ts effectiveFloors).
  const recentSeed = isRecentSeed(ctx.track.year)
  const deficits = SUPPLEMENT_TARGET_CATEGORIES.map((t) => ({
    category: t.category,
    want: (t.category === 'descendant' && recentSeed ? 0 : t.want) - countByCat(t.category),
  })).filter((d) => d.want > 0)
  if (deficits.length === 0) {
    return {
      recs,
      ...stats,
      pipeline: mkPipeline({ attempted: false, skippedReason: 'no_deficit' }),
      timingBreakdown,
      outcomes: outcomesAll,
      weakTrackIds,
    }
  }

  // Peer piggyback: a peer-only shortfall never triggers a supplement, but
  // since the core categories are already forcing this round-trip, topping
  // peer up in the SAME call costs nothing extra (max_tokens was raised to
  // 1600 in kinship.ts to fit the worst case).
  const peerShort = PEER_FLOOR - countByCat('peer')
  if (peerShort > 0) {
    // peer 0이면 위 표에서 이미 want 1로 들어와 있다 — 중복 항목 대신 2까지로 올린다.
    const existing = deficits.find((d) => d.category === 'peer')
    if (existing) existing.want = Math.max(existing.want, peerShort)
    else deficits.push({ category: 'peer', want: peerShort })
  }

  const deficitLabel = deficits
    .map((d) => `${d.category}(-${d.want})`)
    .join('+')

  // Only spend the second Sonnet call if there's headroom before the hard cap.
  const remaining = deadlineMs - Date.now()
  if (remaining < SUPPLEMENT_MIN_HEADROOM_MS) {
    console.log(
      `[curate] verify-gap: ${deficitLabel} under floor but only ${remaining}ms left — skipping supplement`
    )
    return {
      recs,
      ...stats,
      pipeline: mkPipeline({
        attempted: false,
        skippedReason: 'headroom',
        deficits,
      }),
      timingBreakdown,
      outcomes: outcomesAll,
      weakTrackIds,
    }
  }
  console.log(`[curate] verify-gap: ${deficitLabel} under floor — supplementing`)

  // 과잉 요청: 보충분도 verify에서 깎이므로 결핍보다 1곡 여유(상한 3)를
  // 요청한다. floor/게이트/라벨 판단은 원 deficits, 프롬프트·stats.requested만
  // 이 값 — 분리하지 않으면 결핍 규모 분석이 부푼다.
  // 총 요청량 상한 5곡: 2026-08-16 실측에서 8곡(3+2+3) 요청 시 보충 응답이 max_tokens(1600)에
  // 절단돼 outcome=failed·added=0으로 끝났다(#205/#215/#221/#226/#235 — 25~26s 뒤 빈손). 곡당
  // 출력이 fit/rank/progression/원형까지 ~250tok라 8곡은 안 들어간다. 우선순위(kinship >
  // influence > descendant > peer)로 결핍부터 채우고 남는 자리에 여유분 1을 준다.
  const PRIORITY: Category[] = ['kinship', 'influence', 'descendant', 'peer']
  const SUPPLEMENT_MAX_TRACKS = 5
  const ordered = [...deficits].sort((a, b) => PRIORITY.indexOf(a.category) - PRIORITY.indexOf(b.category))
  let budget = SUPPLEMENT_MAX_TRACKS
  const requested: { category: Category; want: number }[] = []
  for (const d of ordered) {
    const want = Math.min(d.want, budget)
    if (want <= 0) continue
    requested.push({ category: d.category, want })
    budget -= want
  }
  for (const r of requested) {
    if (budget <= 0) break
    if (r.want < 3) {
      r.want += 1
      budget -= 1
    }
  }

  // 실패 아티스트의 실제 Spotify 곡 목록을 탈락 사유에 붙인다(제목 오기·영문 제목 교정 근거).
  // Spotify 검색 1회/아티스트(≤6), 병렬, 하드캡 여유가 있을 때만 — 유료 호출 아님.
  await attachArtistCatalogs(first.failures, { signal, deadlineMs })
  const tSup = Date.now()
  const supplement = await supplementKinship({
    ledger,
    ctx,
    deficits: requested,
    avoid: llm.tracks.map((t) => ({ artist: t.artist, track: t.track })),
    // First-pass drop reasons: lets Sonnet correct album/year typos (those
    // re-submissions are allowed through the avoid list) instead of guessing
    // blind. Infra failures are deliberately NOT in here.
    verifyFailures: first.failures,
    ...(weakLeapNotes.length > 0 ? { weakLeapNotes } : {}),
    signal,
  })
  timingBreakdown.supplementSonnet = Date.now() - tSup
  if (supplement.tracks.length === 0) {
    return {
      recs,
      ...stats,
      pipeline: mkPipeline({
        attempted: true,
        deficits,
        requested,
        added: 0,
        outcome: supplement.outcome,
        rawReturned: supplement.rawReturned,
      }),
      timingBreakdown,
      outcomes: outcomesAll,
      weakTrackIds,
    }
  }

  const tSupVerify = Date.now()
  const second = await verifyBatch(
    supplement.tracks,
    state,
    chainArtistIds,
    signal,
    deadlineMs,
    'supplement'
  )
  timingBreakdown.supplementVerify = Date.now() - tSupVerify
  failSamplesAll.push(...second.failSamples)
  outcomesAll.push(...second.outcomes)
  recs.push(...second.accepted)
  stats.proposedByLLM += second.proposed
  stats.verifiedOnSpotify += second.verified
  stats.droppedAsDuplicate += second.droppedAsDuplicate
  stats.droppedByDiversity += second.droppedByDiversity
  stats.droppedByInfra += second.droppedByInfra
  temporalReclassified += second.temporalReclassified
  stats.supplemented = second.accepted.length > 0
  mergeVerifyBreakdown(breakdown, second.breakdown)

  return {
    recs,
    ...stats,
    pipeline: mkPipeline({
      attempted: true,
      deficits,
      requested,
      added: second.accepted.length,
      outcome: supplement.outcome,
      rawReturned: supplement.rawReturned,
    }),
    timingBreakdown,
    outcomes: outcomesAll,
    weakTrackIds,
  }
}

// ---------------------------------------------------------------------------
// Persist
// ---------------------------------------------------------------------------

async function saveCuration(args: {
  query: string | null
  seedTrackId: string
  parentCurationId: number | null
  lineageNotes: string
  recs: RecWithVerified[]
  pipelineStats: PipelineStatsV1
}): Promise<number> {
  return await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(curations)
      .values({
        userId: LOCAL_USER,
        query: args.query,
        seedTrackId: args.seedTrackId,
        parentCurationId: args.parentCurationId,
        lineageNotes: args.lineageNotes,
        pipelineStats: args.pipelineStats,
      })
      .returning({ id: curations.id })
    const curationId = inserted[0].id

    if (args.recs.length > 0) {
      // Assign position per category in input order.
      const counters = new Map<Category, number>()
      const rows = args.recs.map((r) => {
        const c = counters.get(r.category) ?? 0
        counters.set(r.category, c + 1)
        return {
          curationId,
          trackId: r.trackId,
          category: r.category,
          sonicLink: r.sonic_link,
          linkDimensions: r.link_dimensions,
          position: c,
          // 검증기의 표시 연도(컴필/리이슈 에디션이면 LLM이 주장한 오리지널 연도) — 상세 페이지가
          // tracks.album_release_date 대신 이걸 우선 쓴다.
          displayYear: r.year,
        }
      })
      await tx.insert(curationTracks).values(rows)
    }

    return curationId
  })
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Total wall-clock cap on a single curation. We've seen Sonnet's per-call
 * timeout get swallowed by the SDK on Vercel, so this outer race is the
 * final safety net before the platform itself kills the function. With Fluid
 * Compute the platform cap is 300s and the chat route caps at 110s, so this
 * sits at 100s — comfortably inside both, while giving the full
 * first-call + schema-retry + supplement path room to finish instead of being
 * cut off mid-flight (the old 45s cap was the real cause of the 1-minute
 * timeouts: a normal 30s Sonnet call + one retry already blew past it).
 * Anything still running when this fires is reported as `llm_failed` (the most
 * common cause) so the chat UI shows a typed error instead of a generic 504.
 */
// 2026-08-16: 100s → 240s. Fluid 300s / chat race 280s 안. "시간은 오래 걸려도 매칭이 좋았으면"이라는
// 결정에 따라 1차 콜 90s·보충 50s·판정 30s·압축 재시도가 전부 들어가고도 여유가 남게 잡았다.
const RUN_CURATION_HARD_CAP_MS = 240_000

// Kinship-leap audit (Phase A, log-only) budget: hard 5s race so the audit
// can never delay the save meaningfully, and it only runs at all when at
// least 8s remain before the curation hard cap.
const LEAP_AUDIT_TIMEOUT_MS = 5_000
const LEAP_AUDIT_MIN_HEADROOM_MS = 8_000

// leap Phase B(B0): **2026-08-16부터 기본 on** (LEAP_PHASE_B=0으로만 끈다). 감사가 1차
// verify 직후로 이동하고, weak_leap(시드와 장르 겹침 + 연도 차 10년 미만) 픽이
// kinship 선별에서 뒤로 밀리고 floor 계산에서 제외된다(카테고리 무변경 — 비파괴.
// peer 재분류는 B1로 보류). 보충이 추가한 kinship 픽은 미감사
// (pipeline_stats.phaseB.supplementAudited=false로 명시 기록).
// 왜 기본 on: "같은 장르·같은 시대 후보는 kinship이 아니다"를 프롬프트 권고가 아니라
// Spotify 장르·Last.fm 태그·연도로 결정적으로 집행하기 위해(사용자 요청 ①). 감사가
// unknown(재료 부족)이면 집행하지 않는다.
// 함수인 이유: 모듈 상수로 두면 스크립트(러너)의 정적 import가 호이스팅되어
// process.loadEnvFile('.env.local')보다 먼저 평가되고, .env.local의
// LEAP_PHASE_B가 영영 무시된다.
const isLeapPhaseBEnabled = () => process.env.LEAP_PHASE_B !== '0'
// 감사(≤5s) 자체의 게이트. 예전엔 보충 헤드룸(38s)까지 합산해 43s였는데 그러면 Sonnet이
// 조금만 늦어도 감사가 통째로 빠져 집행이 안 됐다. 보충은 자기 게이트를 따로 본다.
const PHASE_B_AUDIT_MIN_HEADROOM_MS = LEAP_AUDIT_TIMEOUT_MS + LEAP_AUDIT_MIN_HEADROOM_MS

/**
 * Shared leap-audit wrapper: Phase A(플래그 off — 최종 recs 대상)와 B0(플래그
 * on — 1차 verify 직후 대상)가 같은 로직을 쓴다. Budget-gated + 5s race,
 * 절대 throw하지 않으며, 감사할 픽이 없으면 undefined(leap 필드 생략).
 */
async function runLeapAudit(args: {
  seedYear: number
  seedVocab: string[]
  picks: RecWithVerified[]
  headroomMs: number
  minHeadroomMs: number
  signal?: AbortSignal
}): Promise<PipelineStatsV1['leap']> {
  const { seedYear, seedVocab, picks, headroomMs, minHeadroomMs, signal } = args
  if (picks.length === 0) return undefined
  if (signal?.aborted || headroomMs <= minHeadroomMs) {
    return { status: 'skipped' }
  }
  const tLeap = Date.now()
  try {
    const verdicts = await Promise.race([
      auditKinshipLeaps({
        seedYear,
        seedVocab,
        picks: picks.map((r) => ({
          trackId: r.trackId,
          artistId: r.artistId,
          artistName: r.artistName,
          trackName: r.trackName,
          year: r.year,
          linkDimensions: r.link_dimensions,
        })),
      }),
      sleep(LEAP_AUDIT_TIMEOUT_MS).then(() => null),
    ])
    if (!verdicts) {
      console.log(
        `[leap] audit timed out after ${Date.now() - tLeap}ms — skipped`
      )
      return { status: 'timeout' }
    }
    for (const v of verdicts) {
      console.log(
        `[leap] kinship "${v.artistName} — ${v.trackName}" Δyear=${
          v.deltaYear ?? '?'
        } overlap=[${v.overlap.join(', ')}] dims=[${v.dims.join(', ')}] → ${
          v.verdict
        } (${Date.now() - tLeap}ms)`
      )
    }
    return { status: 'ok', verdicts }
  } catch (err) {
    console.log(
      `[leap] audit failed — skipped (${
        err instanceof Error ? err.message : String(err)
      })`
    )
    return { status: 'failed' }
  }
}

export async function runCuration(args: {
  query: string | null
  seed: CurationSeedInput
  parentCurationId?: number | null
  /** 사용자가 명시적으로 조향한 깊이 (intent.depth). 부재 → mixed 유지. */
  depth?: 'mainstream' | 'balanced' | 'deep'
  /** 사용자가 지목한 참조 곡 (intent.reference). */
  reference?: { artist?: string; track: string; note?: string }
  /** 사용자가 지목한 연결 축 (intent.focus_dimension). */
  focus?: LinkDimension
}): Promise<CurateResult> {
  const start = Date.now()
  // The race alone never *cancelled* anything: after the cap resolved
  // llm_failed, the inner work kept running — more Sonnet/Spotify calls and
  // eventually a DB save the user never saw (an orphan curation in history).
  // Now the cap also aborts, and the signal reaches every downstream call
  // plus a gate in front of saveCuration.
  const controller = new AbortController()
  let capTimer: ReturnType<typeof setTimeout> | undefined
  const hardCap = new Promise<CurateResult>((resolve) => {
    capTimer = setTimeout(() => {
      controller.abort(
        new Error(`curation exceeded ${RUN_CURATION_HARD_CAP_MS}ms (hard cap)`)
      )
      resolve({
        ok: false,
        code: 'llm_failed',
        message: `curation exceeded ${RUN_CURATION_HARD_CAP_MS}ms (hard cap)`,
      })
    }, RUN_CURATION_HARD_CAP_MS)
  })
  const work = runCurationInner(args, start, controller.signal)
  try {
    return await Promise.race([work, hardCap])
  } finally {
    clearTimeout(capTimer)
  }
}

async function runCurationInner(
  args: {
    query: string | null
    seed: CurationSeedInput
    parentCurationId?: number | null
    depth?: 'mainstream' | 'balanced' | 'deep'
    reference?: { artist?: string; track: string; note?: string }
    focus?: LinkDimension
  },
  t0: number,
  signal: AbortSignal
): Promise<CurateResult> {
  // 이 큐레이션의 LLM 사용량 원장 — 단계별 토큰·검색 수를 모아 pipeline_stats.usage로.
  const ledger = createUsageLedger()
  // Capture each phase's duration so the TOTAL line can print a single
  // breakdown (seed/ctx/sonnet/verify/save) — the fastest way to read, in
  // production logs, exactly which phase dominates a slow curation. Sonnet is
  // expected to be the bulk; the breakdown makes any surprise (e.g. verify
  // ballooning on a rate-limit) obvious without grepping separate lines.
  const dur: Record<string, number> = {}
  const lap = (name: string, start: number) => {
    const ms = Date.now() - start
    dur[name] = ms
    console.log(`[curate] ${name} ${ms}ms`)
  }

  try {
    await ensureLocalUser()

    const tSeed = Date.now()
    const seed = await resolveSeed(args.seed)
    lap('resolveSeed', tSeed)
    if (!seed) {
      return {
        ok: false,
        code: 'seed_not_found',
        message: '시드 곡을 찾지 못했어요.',
      }
    }

    const tCtx = Date.now()
    // 시드 dossier(웹 검색, Haiku)는 컨텍스트 빌드·체인 조회와 병렬 — 15s 캡,
    // best-effort. Sonnet 콜 앞이라 wall-clock에 더해지므로 캡을 넘긴 dossier는
    // 버린다(docs/seed-dossier.md).
    const [ctx, chainCtx, dossierRes] = await Promise.all([
      buildSeedContext(seed),
      args.parentCurationId
        ? collectChainContext(args.parentCurationId)
        : Promise.resolve({
            chainArtistIds: new Set<string>(),
            chainArtistNames: [] as string[],
            chainNarrative: [] as string[],
            chainAxisHint: null as string | null,
            ancestorIds: [] as number[],
          }),
      buildSeedDossier({
        seed: {
          trackId: seed.trackId,
          name: seed.name,
          artist: seed.artistName,
          album: seed.album,
          year: seed.year,
        },
        signal,
        ledger,
      }),
    ])
    let dossierStats: PipelineStatsV1['dossier']
    if (dossierRes.status === 'ok') {
      ctx.dossier = renderDossierForPrompt(dossierRes.dossier)
      ctx.dossierJudge = renderDossierForJudge(dossierRes.dossier)
      const d = dossierRes.dossier
      dossierStats = {
        status: 'ok',
        ms: d.ms,
        searches: d.searches,
        cached: dossierRes.cached,
        chords: d.chords
          ? {
              raw: d.chords.raw,
              key: d.chords.key ?? null,
              roman: d.chords.roman ?? null,
              device: d.chords.device ?? null,
              confidence: d.chords.confidence ?? null,
            }
          : null,
        ...(d.tempo ? { tempo: { bpm: d.tempo.bpm ?? null, meter: d.tempo.meter ?? null, feel: d.tempo.feel ?? null } } : {}),
        facts: d.facts.length,
        // 사실 본문(200자 캡)도 남긴다 — 벤치가 "정답명이 프롬프트에 어떤 형태로든
        // 있었나"(누출)를 사후 산출하려면 개수만으론 부족하다(2026-08-16 codex R2).
        factTexts: d.facts.slice(0, 4).map((f) => (f.text.length > 200 ? `${f.text.slice(0, 199)}…` : f.text)),
        similar: d.similarClaimed.map((x) => `${x.artist} — ${x.track}`),
        ...(d.sameDeviceSongs.length ? { sameDeviceSongs: d.sameDeviceSongs } : {}),
        sources: d.sources.slice(0, 8),
      }
    } else if (dossierRes.status === 'disabled') {
      dossierStats = undefined
    } else {
      dossierStats = {
        status: dossierRes.status,
        ms: dossierRes.status === 'empty' || dossierRes.status === 'timeout' || dossierRes.status === 'failed' ? dossierRes.ms : 0,
        searches: dossierRes.status === 'empty' ? dossierRes.searches : 0,
        cached: false,
        chords: null,
        facts: 0,
        similar: [],
        sources: [],
      }
    }
    // 사용자가 지목한 참조 곡/축 — kinship 후보 강제 포함 + 우선 축.
    if (args.reference) {
      ctx.reference = { ...args.reference, ...(args.focus ? { focus: args.focus } : {}) }
    } else if (args.focus) {
      ctx.focusDimension = args.focus
    }
    // Chain artists go into the prompt as a hard avoid-list (they'd be
    // dropped in verify anyway — don't let Sonnet waste slots on them).
    if (chainCtx.chainArtistNames.length > 0) {
      ctx.chainAvoidArtists = chainCtx.chainArtistNames
    }
    // Journey narrative from the immediate ancestors — continuity hint only,
    // the current seed always wins (the prompt says so explicitly).
    if (chainCtx.chainNarrative.length > 0) {
      ctx.chainNarrative = chainCtx.chainNarrative
    }
    // Overused-axis advisory from the recent chain (accepted picks only).
    if (chainCtx.chainAxisHint) {
      ctx.chainAxisHint = chainCtx.chainAxisHint
    }
    // User's raw chat text as a steering hint. Digging passes query=null so
    // this naturally drops out. Calibration runs ("[calibration]"-prefixed
    // query) omit userNote ENTIRELY — 마커만 벗겨 넣으면 러너의 인공 문자열
    // ("chain from #N", 시드 반복)이 조향 힌트로 오염된다.
    const isCalibrationRun = args.query?.startsWith('[calibration]') ?? false
    const note = isCalibrationRun ? undefined : args.query?.trim()
    if (note) {
      ctx.userNote = note.length > 200 ? `${note.slice(0, 199)}…` : note
    }
    // Explicit user depth steering (intent.depth) — an EXPLICIT input signal,
    // not a library inference, so it may override the login-less 'mixed'
    // fallback (CLAUDE.md 규약 10). Absent/balanced keeps 'mixed'.
    if (args.depth === 'mainstream') {
      ctx.listenerProfile.librarySophistication = 'mainstream'
    } else if (args.depth === 'deep') {
      ctx.listenerProfile.librarySophistication = 'obscure'
    }
    lap('buildSeedContext+chain (parallel)', tCtx)

    let llm: KinshipResponse
    const tLlm = Date.now()
    try {
      llm = await recommendKinship(ctx, t0 + RUN_CURATION_HARD_CAP_MS, signal, ledger)
      lap('recommendKinship (Sonnet)', tLlm)
      // 1차 콜이 명명한 시드 원형 — 보충 콜과 kinship 판정 콜이 같은 기준을 쓴다.
      ctx.seedArchetypes = llm.seed_archetypes
      console.log(`[curate] seed archetypes: ${llm.seed_archetypes.join(' / ')}`)
    } catch (err) {
      lap('recommendKinship FAILED', tLlm)
      return {
        ok: false,
        code: 'llm_failed',
        message:
          err instanceof Error ? err.message : 'LLM 호출이 실패했습니다.',
      }
    }

    const tVerify = Date.now()
    const { recs, supplemented, pipeline, timingBreakdown, ...stats } =
      await verifyAndFilter(
      llm,
      ctx,
      seed.trackId,
      chainCtx.chainArtistIds,
      t0 + RUN_CURATION_HARD_CAP_MS,
      signal,
      ledger
    )
    lap('verifyAndFilter', tVerify)
    if (supplemented) console.log('[curate] supplement added tracks')

    if (recs.length === 0) {
      return {
        ok: false,
        code: 'all_dropped',
        message: '추천 후보가 모두 검증/필터에서 제외됐어요.',
      }
    }

    // Kinship-leap audit — 플래그 off(Phase A): 보충까지 끝난 최종 recs 전체를
    // 감사(log-only, 관측 커버리지 최대). 플래그 on(B0): verifyAndFilter가
    // 1차 verify 직후 이미 감사·집행했으므로 그 결과를 그대로 쓰고 여기서
    // 다시 돌지 않는다 — 보충 추가 kinship 픽 미감사는 B0의 명시적
    // 블라인드스팟(pipeline_stats.phaseB.supplementAudited=false).
    let leapStats: PipelineStatsV1['leap'] = pipeline.leap
    if (!isLeapPhaseBEnabled()) {
      leapStats = await runLeapAudit({
        seedYear: seed.year,
        seedVocab: [
          ...ctx.spotifyGenres,
          ...ctx.lastfmTrackTags,
          ...ctx.lastfmArtistTags,
        ],
        picks: recs.filter((r) => r.category === 'kinship'),
        headroomMs: t0 + RUN_CURATION_HARD_CAP_MS - Date.now(),
        minHeadroomMs: LEAP_AUDIT_MIN_HEADROOM_MS,
        signal,
      })
    }

    // Save gate: if the hard cap already fired, the user has been shown an
    // error — writing the curation now would create an orphan row that
    // appears in history as a ghost. Drop the work instead.
    if (signal.aborted) {
      console.log(
        `[curate] aborted before save (${Date.now() - t0}ms) — skipping DB write`
      )
      return {
        ok: false,
        code: 'llm_failed',
        message: 'curation aborted at save gate (hard cap)',
      }
    }

    // 카테고리 시간축 감사 (log-only, 집행 없음 — leap Phase A 패턴):
    // influence는 시드보다 앞, descendant는 뒤가 정상(±2 슬랙), peer는
    // |Δ|>10만 관측. 순수 인메모리 — 실패할 수 없다.
    let temporalAudit: PipelineStatsV1['categoryTemporalAudit']
    if (seed.year > 0) {
      const t = {
        influenceAfterSeed: 0,
        descendantBeforeSeed: 0,
        peerOutOfEra: 0,
        skippedUnknownYear: 0,
      }
      for (const r of recs) {
        if (r.year === null) {
          t.skippedUnknownYear++
          continue
        }
        if (r.category === 'influence' && r.year > seed.year + 2) {
          t.influenceAfterSeed++
        } else if (r.category === 'descendant' && r.year < seed.year - 2) {
          t.descendantBeforeSeed++
        } else if (r.category === 'peer' && Math.abs(r.year - seed.year) > 10) {
          t.peerOutOfEra++
        }
      }
      temporalAudit = { ...t, reclassified: pipeline.temporalReclassified ?? 0 }
      const flagged =
        t.influenceAfterSeed + t.descendantBeforeSeed + t.peerOutOfEra
      if (flagged > 0) {
        console.log(
          `[audit] temporal: influence-after=${t.influenceAfterSeed} descendant-before=${t.descendantBeforeSeed} peer-out-of-era=${t.peerOutOfEra}`
        )
      }
    }

    // Observability payload for curations.pipeline_stats — assembled from
    // material that is all complete by now (verify/supplement detail, leap
    // outcome, phase timings). Pure in-memory work; cannot fail the save.
    const pipelineStats: PipelineStatsV1 = {
      v: 1,
      verify: pipeline.verify,
      supplement: pipeline.supplement,
      ...(leapStats ? { leap: leapStats } : {}),
      ...(temporalAudit ? { categoryTemporalAudit: temporalAudit } : {}),
      ...(pipeline.phaseB ? { phaseB: pipeline.phaseB } : {}),
      ...(pipeline.proposals ? { proposals: pipeline.proposals } : {}),
      ...(pipeline.kinshipPool ? { kinshipPool: pipeline.kinshipPool } : {}),
      ...(pipeline.lineagePool ? { lineagePool: pipeline.lineagePool } : {}),
      ...(dossierStats ? { dossier: dossierStats } : {}),
      seedArchetypes: llm.seed_archetypes,
      usage: { ...ledger.entries, estUsd: estimateLedgerUsd(ledger.entries) },
      ...(args.reference || args.focus
        ? { steering: { ...(args.reference ? { reference: args.reference } : {}), ...(args.focus ? { focus: args.focus } : {}) } }
        : {}),
      timings: {
        seed: dur['resolveSeed'] ?? 0,
        ctx: dur['buildSeedContext+chain (parallel)'] ?? 0,
        sonnet: dur['recommendKinship (Sonnet)'] ?? 0,
        verify: dur['verifyAndFilter'] ?? 0,
        ...timingBreakdown,
        ...(dossierStats ? { dossier: dossierStats.ms } : {}),
        ...(pipeline.kinshipPool?.judge ? { judge: pipeline.kinshipPool.judge.ms } : {}),
      },
    }

    const tSave = Date.now()
    const curationId = await saveCuration({
      query: args.query,
      seedTrackId: seed.trackId,
      parentCurationId: args.parentCurationId ?? null,
      lineageNotes: llm.lineage_notes,
      recs,
      pipelineStats,
    })
    lap('saveCuration', tSave)
    const total = Date.now() - t0
    const sonnetMs = dur['recommendKinship (Sonnet)'] ?? 0
    const sonnetPct = total > 0 ? Math.round((sonnetMs / total) * 100) : 0
    console.log(
      `[curate] TOTAL ${total}ms ` +
        `[seed=${dur['resolveSeed'] ?? 0} ` +
        `ctx=${dur['buildSeedContext+chain (parallel)'] ?? 0} ` +
        `sonnet=${sonnetMs}(${sonnetPct}%) ` +
        `verify=${dur['verifyAndFilter'] ?? 0} ` +
        `save=${dur['saveCuration'] ?? 0}]`
    )

    const byCat: CurateOk['categories'] = {
      influence: [],
      peer: [],
      descendant: [],
      kinship: [],
    }
    for (const r of recs) {
      byCat[r.category].push({
        id: r.trackId,
        name: r.trackName,
        artist: r.artistName,
        album: r.album,
        year: r.year,
        spotifyUrl: r.spotifyUrl,
        previewUrl: r.previewUrl,
        coverUrl: r.coverUrl,
        category: r.category,
        sonic_link: r.sonic_link,
        link_dimensions: r.link_dimensions,
      })
    }

    return {
      ok: true,
      curationId,
      seed: {
        id: seed.trackId,
        name: seed.name,
        artist: seed.artistName,
        album: seed.album,
        year: seed.year,
        spotifyUrl: seed.spotifyUrl,
        previewUrl: seed.previewUrl,
      },
      lineage_notes: llm.lineage_notes,
      categories: byCat,
      stats,
    }
  } catch (err) {
    console.log(
      `[curate] CATCH after ${Date.now() - t0}ms: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return {
      ok: false,
      code: 'unknown',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}
