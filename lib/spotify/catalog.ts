import { spotifyFetch } from './client'
import type {
  SpotifyArtistFull,
  SpotifyPagedResponse,
  SpotifyTrack,
} from './types'
import { upsertArtistsFromTracks, upsertTracks } from './upsert'

/**
 * Catalog-level Spotify helpers shared by the kinship curator.
 * - Search a single track by free-text or artist/track pair.
 * - Get a single track.
 * - Verify a (artist, track, album, year) tuple against Spotify search results,
 *   returning the canonical Spotify track if it really exists.
 *
 * All calls use the app-level (Client Credentials) token — these are public
 * catalog endpoints, so no user login is involved. They auto-upsert the
 * track/artist into our DB so downstream code can reference DB rows.
 */

export type SpotifyTrackWithPopularity = SpotifyTrack & { popularity: number }

export function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip combining marks
    .replace(/^(the|a) /i, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * &↔and 표기차 흡수용 **보조** 정규화. 기준 정규화 자체에 &→and를 넣으면
 * "Earth Wind Fire"↔"Earth, Wind & Fire"처럼 &-생략 표기(기존엔 매치)가
 * 회귀한다 — 그래서 기준은 그대로 두고, 비교 지점에서 base쌍 OR and쌍을
 * 나란히 본다(구 동작과 &↔and 수정의 엄격한 상위집합).
 * (+/×/x는 AC/DC·Charli XCX류 위양성 때문에 보류.)
 */
function normalizeForMatchAnd(s: string): string {
  return normalizeForMatch(s.replace(/&/g, ' and '))
}

/** 필드필터 쿼리 값 새니타이즈 — 값 안의 따옴표가 필드 문법을 깨고 400을 낸다. */
const dq = (s: string) => s.replace(/"/g, ' ').trim()

/** "1968-11-22" | "1968-11" | "1968" → 1968 */
function yearOf(date: string | undefined | null): number | null {
  if (!date) return null
  const m = /^(\d{4})/.exec(date)
  return m ? Number(m[1]) : null
}

// Karaoke/tribute factories pollute Spotify search for obscure queries — a
// seed resolved to "Ameritz Karaoke" poisons the whole curation downstream.
// Word patterns only (bare "cover" would false-positive on legit titles like
// "Undercover"). Checked against artist name, album name, and track name.
const SEED_NOISE_RE =
  /\bkaraoke\b|\btribute\b|\bmade famous\b|\bin the style of\b|\b8[- ]?bit\b|\blullaby\b|\bcover version\b|\boriginally performed\b/i

export function isNoiseCandidate(c: SpotifyTrackWithPopularity): boolean {
  return (
    SEED_NOISE_RE.test(c.artists[0]?.name ?? '') ||
    SEED_NOISE_RE.test(c.album?.name ?? '') ||
    SEED_NOISE_RE.test(c.name)
  )
}

/**
 * Pick the best seed candidate instead of blindly taking Spotify's top hit:
 * 1. drop karaoke/tribute noise (unless that empties the pool),
 * 2. prefer candidates whose normalized title appears verbatim in the query
 *    (the intent classifier emits "<artist> <track>", so a real title match
 *    beats fuzzy relevance),
 * 3. within those, prefer candidates whose ARTIST also appears in the query —
 *    popularity alone would let a more famous artist's identically-titled
 *    song beat the artist the user actually named ("tame impala elephant"
 *    must not resolve to a bigger act's "Elephant"). Popularity only breaks
 *    ties inside the preferred set,
 * 4. otherwise keep Spotify's own relevance order (first item).
 */
function pickSeedCandidate(
  items: SpotifyTrackWithPopularity[],
  query: string
): SpotifyTrackWithPopularity | null {
  const clean = items.filter((c) => !isNoiseCandidate(c))
  const pool = clean.length > 0 ? clean : items
  const qn = normalizeForMatch(query)
  const qnAnd = normalizeForMatchAnd(query)
  const exact = pool.filter((c) => {
    const title = normalizeForMatch(c.name)
    const titleAnd = normalizeForMatchAnd(c.name)
    return (
      (title.length > 0 && qn.includes(title)) ||
      (titleAnd.length > 0 && qnAnd.includes(titleAnd))
    )
  })
  if (exact.length > 0) {
    // Artist evidence: the full artist phrase appears in the query, or (for
    // multi-word names) at least two substantial tokens do. A single common
    // word is NOT enough — that would misfire on generic-word artist names.
    const artistMatched = exact.filter((c) => {
      const artist = normalizeForMatch(c.artists[0]?.name ?? '')
      if (!artist) return false
      if (qn.includes(artist)) return true
      if (qnAnd.includes(normalizeForMatchAnd(c.artists[0]?.name ?? ''))) {
        return true
      }
      const tokens = artist.split(' ').filter((t) => t.length >= 3)
      return tokens.length >= 2 && tokens.every((t) => qn.includes(t))
    })
    const preferred = artistMatched.length > 0 ? artistMatched : exact
    return preferred.slice().sort((a, b) => b.popularity - a.popularity)[0]
  }
  return pool[0] ?? null
}

/**
 * Search for a single track (seed resolution). Returns the best candidate per
 * pickSeedCandidate, or null.
 *
 * Hint tier: intent가 아티스트/제목 경계를 확실히 안 경우에만 전달하는
 * artist_hint/track_hint가 **둘 다** 있으면 필드필터 검색을 1차로 시도한다
 * (정밀도↑; 픽 쿼리도 힌트 조합을 써서 제목 정확일치 우선순위를 보존).
 * 미스 시 현행 free-text로 폴백 — 오파싱의 최악은 낭비 콜 1회다.
 */
export async function searchOneTrack(
  query: string,
  hints?: { artistHint?: string; trackHint?: string }
): Promise<SpotifyTrackWithPopularity | null> {
  const accept = async (hit: SpotifyTrackWithPopularity) => {
    await upsertArtistsFromTracks([hit])
    await upsertTracks([hit])
    return hit
  }

  if (hints?.artistHint && hints?.trackHint) {
    const fq = `track:"${dq(hints.trackHint)}" artist:"${dq(hints.artistHint)}"`
    const resp = await spotifyFetch<{
      tracks: SpotifyPagedResponse<SpotifyTrackWithPopularity>
    }>(`/v1/search?q=${encodeURIComponent(fq)}&type=track&limit=10`)
    const hit = pickSeedCandidate(
      resp?.tracks.items ?? [],
      `${hints.artistHint} ${hints.trackHint}`
    )
    if (hit) return accept(hit)
    // miss → free-text 폴백
  }

  const q = encodeURIComponent(query)
  // limit 10 (was 5): pickSeedCandidate's noise filter + exact-title +
  // artist-evidence guards do the ranking, so a wider pool only helps —
  // obscure seeds whose canonical version sat at rank 6-10 now resolve.
  const resp = await spotifyFetch<{
    tracks: SpotifyPagedResponse<SpotifyTrackWithPopularity>
  }>(`/v1/search?q=${q}&type=track&limit=10`)
  if (!resp) return null
  const hit = pickSeedCandidate(resp.tracks.items, query)
  if (!hit) return null
  return accept(hit)
}

/** Get a single track including popularity. */
export async function getTrack(
  trackId: string
): Promise<SpotifyTrackWithPopularity | null> {
  const resp = await spotifyFetch<SpotifyTrackWithPopularity>(
    `/v1/tracks/${trackId}`
  )
  return resp ?? null
}

/** Get a single artist's profile (genres etc). */
export async function getArtist(
  artistId: string
): Promise<SpotifyArtistFull | null> {
  return spotifyFetch<SpotifyArtistFull>(`/v1/artists/${artistId}`)
}

/**
 * Batch artist lookup (≤50 ids, one call) — used by the kinship-leap audit to
 * fetch genres for all kinship picks at once. Unknown ids are just absent
 * from the map.
 */
export async function getArtistsBatch(
  artistIds: string[]
): Promise<Map<string, SpotifyArtistFull>> {
  const ids = [...new Set(artistIds)].filter(Boolean).slice(0, 50)
  const map = new Map<string, SpotifyArtistFull>()
  if (ids.length === 0) return map
  const resp = await spotifyFetch<{ artists: (SpotifyArtistFull | null)[] }>(
    `/v1/artists?ids=${ids.join(',')}`
  )
  for (const a of resp?.artists ?? []) {
    if (a) map.set(a.id, a)
  }
  return map
}

export type VerifyTarget = {
  artist: string
  track: string
  album: string
  year: number
}

export type VerifiedTrack = {
  id: string
  name: string
  /** The credit that exactly matched the LLM's claimed artist — not
   * necessarily the first credit. Diversity caps and display use this, so
   * they follow the artist the LLM meant. (tracks 테이블은 canonical하게
   * 첫 크레딧을 저장한다 — upsert.ts 불변.) */
  artistId: string
  artistName: string
  /** Every credited artist on the track — chain exclusion checks all of
   * them so a collab can't sneak past under a different credit's name. */
  allArtistIds: string[]
  album: string
  year: number | null
  spotifyUrl: string | null
  previewUrl: string | null
  coverUrl: string | null
}

/**
 * Why a proposed tuple failed verification. The curator feeds these back into
 * the supplement prompt so Sonnet can fix its metadata instead of repeating
 * the same mistake blind. `infra_failure` is assigned by the *caller* (the
 * curator) when the Spotify call itself failed — verifyTrack throws in that
 * case rather than misreporting a live track as nonexistent.
 */
// Const array + derived type so consumers (e.g. pipeline_stats' zeroed
// Record init) can enumerate every reason — adding a reason here makes any
// hand-rolled record miss a key at compile time instead of silently at runtime.
export const VERIFY_FAIL_REASONS = [
  'not_found',
  'title_mismatch',
  'album_mismatch',
  'year_mismatch',
] as const
export type VerifyFailReason = (typeof VERIFY_FAIL_REASONS)[number]

/**
 * 정확 일치 대신 어떤 완화 게이트로 통과했는지 (pipeline_stats.verify.relaxed 계측).
 * 정체성(artist+title)은 여전히 확인된 상태에서만 붙는다.
 *   artist_contains  주장이 크레딧에 구 단위로 포함("Elvis Costello" ⊂ "Elvis Costello & The Attractions",
 *                    "ODD EYE CIRCLE" ⊂ "LOOΠΔ / ODD EYE CIRCLE") 또는 그 역(2토큰 이상 크레딧)
 *   artist_entity    Spotify 아티스트 검색으로 주장을 엔티티(ID)로 풀어 크레딧 ID로 일치("이소라" → Lee Sora)
 *   title_subtitle   한쪽에만 붙은 괄호/콜론 부제를 뗀 비교("Breathe" = "Breathe (In the Air)")
 *   title_spelling   in'/ing 접미 동일시("Thinkin Bout You" = "Thinking Bout You")
 *   year_grace       album까지 일치했는데 연도만 ±2 밖 — 컴필/리이슈/에디션 차이로 보고 수락
 *   edition          album 불일치 — 정규(album/single) 에디션 중 하나를 골라 수락(LLM 앨범 오기)
 *   edition_comp     정규 에디션이 없어 컴필/리이슈 에디션으로 수락(주장 연도 ≤ 후보 연도)
 */
export const RELAX_KINDS = [
  'artist_contains',
  'artist_entity',
  'title_subtitle',
  'title_spelling',
  'year_grace',
  'edition',
  'edition_comp',
] as const
export type RelaxKind = (typeof RELAX_KINDS)[number]

export type VerifyResult =
  | {
      ok: true
      track: VerifiedTrack
      /** 자동 표기 보정으로 수락됨 — album: 주장 앨범 대신 canonical 앨범(에디션 선택),
       * year: 주장 연도와 다른 연도의 에디션. pipeline_stats 계측용(하위 호환 카운터). */
      canonicalized?: 'album' | 'year'
      /** 정확 일치가 아니라 완화 게이트로 통과한 경우 그 종류(들). 없으면 전부 정확 일치. */
      relaxed?: RelaxKind[]
    }
  | {
      ok: false
      reason: VerifyFailReason
      /** Closest candidate on Spotify — what the supplement prompt needs to
       * tell a typo from a full hallucination. For artist-stage failures
       * (not_found) `artist` carries the credit that DOES have this exact
       * title (repair hint: e.g. "아이유" ↔ "IU" romanization mismatches);
       * for deeper failures the artist already matched so it's omitted. */
      nearest?: {
        artist?: string
        track?: string
        album: string
        year: number | null
      }
    }

// How deep a failed candidate got, so we report the most informative miss:
// year (artist+title+album matched) > album (artist+title) > title (artist
// only) > not_found (nobody matched the artist).
const FAIL_DEPTH: Record<VerifyFailReason, number> = {
  not_found: 0,
  title_mismatch: 1,
  album_mismatch: 2,
  year_mismatch: 3,
}

// --- Title gate -------------------------------------------------------------
// The relaxed tier-2 query doesn't constrain the title at all (and even the
// field-filtered tier is fuzzy), so without our own title check a hallucinated
// title could "verify" as a DIFFERENT real song from the same album/year and
// ship wearing the imagined song's sonic_link. Rule (deliberately strict):
// strip *trailing* version noise from both sides, normalize, then require
// exact equality — a loose contains would let "Run" pass as "Run Away" on the
// same album.

// Trailing decorations that mark the SAME recording (safe to strip from
// either side): remaster/mono/radio edit etc. are presentation variants of
// one recording.
// bare "mix"는 R5 분리 때 빠졌다가 복원(2차 배치 실측): Raw Power(1973)의
// 정규판 트랙명이 "Search and Destroy - Bowie Mix"라 제목 게이트에서 죽고
// 라이브판만 남아 year_mismatch로 위장됐다. "- Remix"는 VARIANT가 잡아
// 보존되므로(strippable = EQUIV && !VARIANT) 다른-녹음 방어는 유지된다.
const EQUIV_NOISE_RE =
  /\b(remaster(ed)?|mono|stereo|single|radio|edit|version|mix|deluxe|expanded|anniversary|reissue|feat\.?|featuring|bonus|\d{4})\b/i
// Markers of a DIFFERENT recording (live take, demo, remix, …). These are
// NEVER stripped: they stay in the normalized title, so "Creep - Live" only
// matches a target that also says live. Without this split, a deluxe
// edition's live/demo bonus track (album partial-matches, often same
// release_date) would verify as the studio original.
// re-recorded와 Taylor's Version은 정의상 다른 녹음 — EQUIV가 아니라 여기
// (초기 배치 오류를 정정: 연도 게이트 하나에 기대던 방어를 제목 게이트로 이중화).
// club/extended/dub/dance/12인치는 bare "mix" 복원(EQUIV)의 가드 — "Club Mix"
// 같은 다른-편집 꼬리가 원곡으로 접히지 않게 한다. VARIANT는 EQUIV와 겹치는
// 꼬리에서만 의미가 있으므로(strippable = EQUIV && !VARIANT) 이 토큰들을
// 넣어도 다른 제목엔 영향 없음.
const VARIANT_NOISE_RE =
  /\b(live|acoustic|demo|remix|instrumental|unplugged|session|take|rehearsal|alternate|a\s?cappella|karaoke|covers?|re-?recorded|taylor'?s version|club|extended|dub|dance|12\s?(?:inch|")|broadcast|bootleg|soundcheck|outtake|arr\.?|arranged|arrangement|tribute|orchestral|symphonic|lullaby|8[- ]?bit|music box)\b/i

/**
 * Remove trailing SAME-recording decorations ("- Remastered 2009", "(Mono
 * Version)", "[2011 Remaster]") — and ONLY trailing ones: a leading
 * parenthetical like "(Don't Fear) The Reaper" is part of the title and must
 * survive. A segment is stripped only when it matches the equivalence
 * vocabulary AND carries no different-recording marker (a mixed "- Live /
 * Remastered" tail must survive so the live take can't pass as the studio
 * cut). The dash rule cuts from the first " - " separator so hyphenated
 * words inside the tail ("Re-Recorded") are still seen as one segment.
 */
export function stripVersionNoise(raw: string): string {
  const strippable = (m: string) =>
    EQUIV_NOISE_RE.test(m) && !VARIANT_NOISE_RE.test(m)
  let s = raw
  for (let guard = 0; guard < 4; guard++) {
    const before = s
    s = s.replace(/\s+-\s+[^]*$/u, (m) => (strippable(m) ? '' : m))
    s = s.replace(/\s*[([][^)\]]*[)\]]\s*$/u, (m) => (strippable(m) ? '' : m))
    if (s === before) break
  }
  return s.trim() || raw
}

// --- Album classes -----------------------------------------------------------
// 에디션 선택·연도 유예에 쓰는 앨범 분류. 정확한 분류가 목적이 아니라
// "이 후보를 정규 에디션으로 볼지, 컴필/리이슈로 볼지"의 힌트다 —
// 오분류의 영향은 표시 연도 선택과 선택 순서뿐(정체성 판정에는 안 쓴다).
const REISSUE_ALBUM_RE = /remaster|deluxe|anniversary|reissue|expanded|legacy/i
const COMPILATION_ALBUM_RE =
  /best|greatest|hits|singles|collection|anthology|soundtrack|essential|recordings|classics|ultimate|definitive|complete|retrospective|golden|\bvol\b|\bvol\./i
// 다른 녹음일 가능성이 높은 앨범(라이브/방송/카라오케/트리뷰트) — 에디션 선택에서
// 제외. LLM이 그 앨범명을 직접 댄 경우(album 일치)에는 물론 통과한다.
const LIVEISH_ALBUM_RE =
  /live|concert|unplugged|sessions?|radio|bbc|mtv|karaoke|tribute|made famous|broadcast|bootleg|a\s?cappella|acapella|instrumental|\bcovers?\b|in the style of|lullab|music box|8[- ]?bit|arr\.? for|arranged for|orchestral|symphonic|\(\s*\d{4}\s*[-–]\s*\d{4}\s*\)/i
// 그레이마켓 컴필("Essential Classics, Vol. 745" 류) — 에디션 선택에서 제외.
const JUNK_ALBUM_RE = /\bvol(?:ume)?\.?\s*\d{3,}|essential classics/i

function isCompLike(cand: SpotifyTrackWithPopularity): boolean {
  const name = cand.album?.name ?? ''
  return (
    cand.album?.album_type === 'compilation' ||
    COMPILATION_ALBUM_RE.test(name) ||
    REISSUE_ALBUM_RE.test(name)
  )
}
const isLiveish = (cand: SpotifyTrackWithPopularity) =>
  LIVEISH_ALBUM_RE.test(cand.album?.name ?? '')

type VerifyFail = Extract<VerifyResult, { ok: false }>

/** Token-boundary phrase containment on normalized (space-separated) strings:
 * "war" must NOT match inside "warchild", while "ok computer" still matches
 * "ok computer oknotok 1997 2017". */
function containsPhrase(hay: string, needle: string): boolean {
  if (!hay || !needle) return false
  return ` ${hay} `.includes(` ${needle} `)
}

// --- Title forms --------------------------------------------------------------
// 제목 게이트는 여전히 "정확 일치"다. 완화는 두 가지뿐이고 둘 다 결정적이다:
//   (1) 부제: 한쪽에만 붙은 괄호/콜론 부제를 뗀 기본형과 다른 쪽 전체형이 같으면
//       같은 곡("Breathe" = "Breathe (In the Air)", "Gloria" = "Gloria: In Excelsis Deo",
//       "(They Long To Be) Close To You" = "Close to You"). 기본형끼리는 비교하지
//       않는다 — "Song (Part 1)" vs "Song (Part 2)"가 "song"으로 만나면 안 되므로.
//       다른 트랙/다른 녹음을 뜻하는 부제(reprise·part·live·remix·숫자…)는 떼지 않는다.
//   (2) 철자: in'/ing 접미 접기("Thinkin"="Thinking", "Lightnin'"="Lightning") —
//       어근 4자 이상에서만(thing/string/bring 같은 짧은 단어는 건드리지 않는다).
// 편집거리류 퍼지 매칭은 쓰지 않는다 — "Run"이 "Run Away"로 통과하는 문이 열린다.
const SUBTITLE_KEEP_RE =
  /\b(reprise|intro|outro|interlude|prelude|skit|part|pt|no|op|vol|chapter|movement|act|version|ver|edit|mix|remix|dub|demo|live|acoustic|instrumental|cover|take|alt|alternate|remaster(?:ed)?|mono|stereo|feat|featuring|ft|with|i{1,3}|iv|vi{0,3}|ix|x)\b|\d/i

const foldIng = (key: string) => key.replace(/\b(\p{L}{4,})ing\b/gu, '$1in')

type TitleForms = {
  /** 전체형 키들: [base, &→and] */
  full: string[]
  /** 부제를 뗀 기본형 키들(없으면 빈 배열) */
  base: string[]
}

function subtitleBase(stripped: string): string | null {
  const okTail = (inner: string) =>
    inner.trim() && !inner.includes(' / ') && !VARIANT_NOISE_RE.test(inner) && !SUBTITLE_KEEP_RE.test(inner)
  // 뒤 괄호 부제
  let m = stripped.match(/^(.*\S)\s*[([]([^)\]]+)[)\]]\s*$/u)
  if (m && okTail(m[2])) return m[1]
  // 앞 괄호 부제
  m = stripped.match(/^\s*[([]([^)\]]+)[)\]]\s*(\S.*)$/u)
  if (m && okTail(m[1])) return m[2]
  // 콜론 부제 ("Gloria: In Excelsis Deo") — 콜론 뒤에 공백이 있을 때만(시각 "12:34"·"Ep.1:Title" 회피)
  m = stripped.match(/^(.*\S)\s*:\s+(\S.*)$/u)
  if (m && okTail(m[2])) return m[1]
  return null
}

function titleForms(raw: string): TitleForms {
  const stripped = stripVersionNoise(raw)
  const keys = (s: string) => [normalizeForMatch(s), normalizeForMatchAnd(s)].filter(Boolean)
  const full = keys(stripped)
  const b = subtitleBase(stripped)
  const base = b ? keys(b).filter((k) => !full.includes(k)) : []
  return { full, base }
}

/** 제목 일치 판정 — 정확 → 부제 → 철자 순으로 시도하고 어떤 완화가 필요했는지 돌려준다. */
function titleMatch(claim: TitleForms, cand: TitleForms): RelaxKind[] | null {
  const meets = (a: string[], b: string[]) => a.some((k) => b.includes(k))
  if (meets(claim.full, cand.full)) return []
  if (meets(claim.full, cand.base) || meets(claim.base, cand.full)) return ['title_subtitle']
  const f = (xs: string[]) => xs.map(foldIng)
  const cf = { full: f(claim.full), base: f(claim.base) }
  const df = { full: f(cand.full), base: f(cand.base) }
  if (meets(cf.full, df.full)) return ['title_spelling']
  if (meets(cf.full, df.base) || meets(cf.base, df.full)) return ['title_subtitle', 'title_spelling']
  return null
}

// --- Artist forms -------------------------------------------------------------
// 아티스트 게이트: 주장 표기의 변형들을 만들어 후보 크레딧과 **정확 일치**시킨다
// (원형 / feat-꼬리 제거 / 병기 괄호 스플릿 / "X & The Y" 접속 꼬리 제거 / 공백 접합).
// 그 위에 두 완화 게이트:
//   contains — 2토큰 이상 구가 크레딧에 통째로 들어 있거나(주장 "Elvis Costello" ⊂ 크레딧
//              "Elvis Costello & The Attractions", "ODD EYE CIRCLE" ⊂ "LOOΠΔ / ODD EYE CIRCLE"),
//              2토큰 이상 크레딧이 주장에 통째로 들어 있는 경우("Jimi Hendrix" ⊂ "The Jimi Hendrix
//              Experience"). 단일 토큰은 안 한다("Prince" ⊂ "Prince Royce" 류 위양성).
//   entity   — Spotify 아티스트 검색으로 주장을 엔티티 ID로 풀고 크레딧 ID로 일치.
//              로마자 표기 클래스("이소라" → Lee Sora)의 정답 경로. 검색 결과 상위 5 중
//              이름이 위 규칙으로 맞는 것 + (비라틴 문자 주장이면) 1위. 실패 뒤에만 1콜.
type ArtistWants = {
  exact: Set<string>
  exactAnd: Set<string>
  joined: Set<string>
  contains: string[]
  containsAnd: string[]
  ids: Set<string>
}

const joinedKey = (s: string) => normalizeForMatch(s).replace(/ /g, '')
const joinable = (s: string) => {
  const tokens = normalizeForMatch(s).split(' ')
  return tokens.length >= 2 && tokens.every((t) => t.length >= 2)
}
const tokenCount = (k: string) => (k ? k.split(' ').length : 0)

function artistClaimForms(artist: string): Set<string> {
  const claimForms = new Set<string>([artist])
  const strippedClaim = artist.replace(/\s+(?:feat\.?|featuring)\s+.+$/i, '')
  if (strippedClaim !== artist) claimForms.add(strippedClaim)
  for (const form of [...claimForms]) {
    // feat-꼬리가 남아있는 원형은 스플릿하지 않는다 — "X feat. Z (Y)"의
    // 괄호는 featured 크레딧 쪽 별칭일 수 있어 오확장 위험(codex 리뷰).
    if (/\s+(?:feat\.?|featuring)\s+/i.test(form)) continue
    const m = form.match(/^(.+?)\s*[(（]([^)）]+)[)）]$/)
    if (m) {
      const outer = m[1].trim()
      const inner = m[2].trim()
      if (outer && inner && !/^(?:feat\.?|featuring|ft\.?|with)\b/i.test(inner)) {
        claimForms.add(outer)
        claimForms.add(inner)
      }
    }
  }
  // 접속 꼬리 제거: "Elvis Costello & The Attractions" → "Elvis Costello",
  // "George Thorogood and The Destroyers" → "George Thorogood". 남는 쪽이
  // 2토큰 이상일 때만("Ike & Tina Turner" → "Ike"는 만들지 않는다).
  for (const form of [...claimForms]) {
    const m = form.match(/^(.+?)\s+(?:&|and|with|x|×|\+)\s+(?:the|his|her|los|las|le|la|die|der)\b.*$/i)
    if (m && tokenCount(normalizeForMatch(m[1])) >= 2) claimForms.add(m[1].trim())
  }
  return claimForms
}

function buildArtistWants(artist: string, ids: Iterable<string> = []): ArtistWants {
  const forms = artistClaimForms(artist)
  const exact = new Set([...forms].map(normalizeForMatch))
  const exactAnd = new Set([...forms].map(normalizeForMatchAnd))
  const joined = new Set([...forms].filter(joinable).map(joinedKey))
  const contains = [...exact].filter((k) => tokenCount(k) >= 2)
  const containsAnd = [...exactAnd].filter((k) => tokenCount(k) >= 2)
  return { exact, exactAnd, joined, contains, containsAnd, ids: new Set(ids) }
}

/** 후보 크레딧 중 주장과 맞는 것 하나 (정확 → contains → entity 순). */
// 포함 일치의 세기. strong = 주장이 크레딧의 머리(접속어/밴드 접미가 뒤따름)거나
// " / "로 나뉜 부분 하나("LOOΠΔ / ODD EYE CIRCLE"). weak = 그 밖의 포함(주장이 크레딧
// 중간·끝에 있음 — "DJ Buddy Holly" ⊃ "Buddy Holly", "Red Hot Chilli Pipers and Jack White"
// ⊃ "Jack White" — 또는 역포함 "The Jimi Hendrix Experience" ⊃ "Jimi Hendrix"). weak는
// LLM이 댄 album까지 일치할 때만 정체성으로 인정한다(에디션 선택에는 안 쓴다).
const CREDIT_CONNECTOR_RE =
  /^(?:and|the|with|feat|featuring|ft|x|vs|y|e|et|und|his|her|band|experience|trio|quartet|quintet|sextet|orchestra|group|ensemble|singers|choir|players|all|allstars|all-stars|big)\b/i

function containKind(creditRaw: string, creditNorm: string, creditAnd: string, wants: ArtistWants): 'strong' | 'weak' | null {
  // strong: " / " 분리 부분과 정확 일치
  if (creditRaw.includes(' / ')) {
    for (const part of creditRaw.split(' / ')) {
      const p = normalizeForMatch(part)
      if (wants.exact.has(p) || wants.exactAnd.has(normalizeForMatchAnd(part))) return 'strong'
    }
  }
  const forwardOn = (hay: string, keys: string[]): 'strong' | 'weak' | null => {
    let out: 'strong' | 'weak' | null = null
    for (const k of keys) {
      if (!containsPhrase(hay, k)) continue
      if (hay.startsWith(k + ' ') && CREDIT_CONNECTOR_RE.test(hay.slice(k.length + 1))) return 'strong'
      out = 'weak'
    }
    return out
  }
  const f1 = forwardOn(creditNorm, wants.contains)
  if (f1 === 'strong') return 'strong'
  const f2 = forwardOn(creditAnd, wants.containsAnd)
  if (f2 === 'strong') return 'strong'
  if (f1 || f2) return 'weak'
  const reverse =
    tokenCount(creditNorm) >= 2 &&
    ([...wants.exact].some((k) => containsPhrase(k, creditNorm)) ||
      [...wants.exactAnd].some((k) => containsPhrase(k, creditAnd)))
  return reverse ? 'weak' : null
}

function findCredit(
  cand: SpotifyTrackWithPopularity,
  wants: ArtistWants
): { credit: { id: string; name: string }; relaxed: RelaxKind[]; weak: boolean } | null {
  for (const a of cand.artists) {
    const n = normalizeForMatch(a.name)
    if (
      wants.exact.has(n) ||
      wants.exactAnd.has(normalizeForMatchAnd(a.name)) ||
      (wants.joined.size > 0 && wants.joined.has(joinedKey(a.name))) ||
      (joinable(a.name) && wants.exact.has(joinedKey(a.name)))
    ) {
      return { credit: a, relaxed: [], weak: false }
    }
  }
  if (wants.ids.size > 0) {
    for (const a of cand.artists) {
      if (wants.ids.has(a.id)) return { credit: a, relaxed: ['artist_entity'], weak: false }
    }
  }
  let weakHit: { id: string; name: string } | null = null
  for (const a of cand.artists) {
    const kind = containKind(a.name, normalizeForMatch(a.name), normalizeForMatchAnd(a.name), wants)
    if (kind === 'strong') return { credit: a, relaxed: ['artist_contains'], weak: false }
    if (kind === 'weak' && !weakHit) weakHit = a
  }
  if (weakHit) return { credit: weakHit, relaxed: ['artist_contains'], weak: true }
  return null
}

// --- Artist entity resolution ------------------------------------------------
type ResolvedArtists = { ids: string[]; names: string[] }
const ENTITY_CACHE_MAX = 500
const entityCache = new Map<string, ResolvedArtists>()
const NON_LATIN_RE = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Cyrillic}\p{Script=Thai}\p{Script=Arabic}]/u
const ENTITY_MIN_FOLLOWERS = 300

/**
 * 주장 아티스트 표기 → Spotify 아티스트 엔티티. 아티스트 검색 상위 5 중
 * 이름이 정확/포함 규칙으로 맞는 것 전부 + 비라틴 문자 주장이면 1위(팔로워 하한).
 * 실패해도 throw하지 않는다(빈 결과). 프로세스 캐시.
 */
async function resolveArtistEntities(
  artist: string,
  signal?: AbortSignal
): Promise<ResolvedArtists> {
  const key = normalizeForMatch(artist)
  const hit = entityCache.get(key)
  if (hit) return hit
  const wants = buildArtistWants(artist)
  let out: ResolvedArtists = { ids: [], names: [] }
  try {
    const resp = await spotifyFetch<{
      artists: {
        items: { id: string; name: string; popularity?: number; followers?: { total?: number } }[]
      }
    }>(`/v1/search?q=${encodeURIComponent(artist)}&type=artist&limit=5`, { signal })
    const items = resp?.artists.items ?? []
    // 비라틴 문자가 2자 이상일 때만 1위를 신뢰한다 — "J연" 같은 한 글자 표기는 아티스트 검색이
    // 엉뚱한 인기 엔티티(YEONJUN)를 1위로 돌려준다(제목 게이트가 막아주지만 보충 목록이 오염된다).
    const nonLatin = (artist.match(new RegExp(NON_LATIN_RE.source, 'gu')) ?? []).length >= 2
    items.forEach((a, i) => {
      const n = normalizeForMatch(a.name)
      const nAnd = normalizeForMatchAnd(a.name)
      const nameOk =
        wants.exact.has(n) ||
        wants.exactAnd.has(nAnd) ||
        (wants.joined.size > 0 && wants.joined.has(joinedKey(a.name))) ||
        wants.contains.some((k) => containsPhrase(n, k)) ||
        wants.containsAnd.some((k) => containsPhrase(nAnd, k)) ||
        (tokenCount(n) >= 2 && [...wants.exact].some((k) => containsPhrase(k, n)))
      const topNonLatin =
        i === 0 && nonLatin && (a.followers?.total ?? 0) >= ENTITY_MIN_FOLLOWERS
      if (nameOk || topNonLatin) {
        out.ids.push(a.id)
        out.names.push(a.name)
      }
    })
  } catch {
    out = { ids: [], names: [] }
  }
  if (entityCache.size >= ENTITY_CACHE_MAX) {
    const oldest = entityCache.keys().next().value
    if (oldest !== undefined) entityCache.delete(oldest)
  }
  entityCache.set(key, out)
  return out
}

// --- Match rule ----------------------------------------------------------------
/** 정체성(artist+title)은 통과했지만 album/year가 주장과 다른 후보 — 에디션 선택 풀. */
type IdentityHit = {
  cand: SpotifyTrackWithPopularity
  credit: { id: string; name: string }
  candYear: number | null
  albumMatched: boolean
  relaxed: RelaxKind[]
}

type MatchOk = {
  hit: SpotifyTrackWithPopularity
  credit: { id: string; name: string }
  displayYear: number | null
  relaxed: RelaxKind[]
}

/**
 * Apply the match rule to one page of search candidates. Pure; no upserts.
 * Gates in order: artist(정확 → contains → entity ID) → title(정확 → 부제 → 철자)
 * → album partial contains (token-boundary) → year ±2 (reissue grace 포함).
 * album/year에서 떨어진 후보는 `identSink`에 모아 호출자가 에디션 선택을 한다.
 * `credit` is the matched credit (drives artistId/artistName downstream);
 * `displayYear` is the year the caller should surface: the candidate's own
 * album year normally, the LLM's claimed original year when a reissue was
 * graced (showing "1973" for a 2009 remaster of a 1973 song, not "2009").
 */
function matchCandidates(
  items: SpotifyTrackWithPopularity[],
  target: VerifyTarget,
  wants: ArtistWants,
  identSink?: IdentityHit[]
): MatchOk | VerifyFail {
  const claimTitle = titleForms(target.track)
  const wantAlbum = normalizeForMatch(target.album)
  const wantAlbumAnd = normalizeForMatchAnd(target.album)

  let bestFail: VerifyFail = { ok: false, reason: 'not_found' }
  const failAt = (
    reason: VerifyFailReason,
    cand: SpotifyTrackWithPopularity,
    candYear: number | null
  ) => {
    if (FAIL_DEPTH[reason] > FAIL_DEPTH[bestFail.reason]) {
      bestFail = {
        ok: false,
        reason,
        // artist도 항상 저장(2차 배치 판독 반영): 깊은 실패에서도 최근접
        // 후보의 크레딧을 알아야 "크레딧 변형 위장" 가설류를 사후 검증하고
        // 보충 피드백이 정확해진다.
        nearest: {
          artist: cand.artists[0]?.name,
          track: cand.name,
          album: cand.album?.name ?? '',
          year: candYear,
        },
      }
    }
  }

  // Repair-hint tracking: a candidate whose (noise-stripped) title exactly
  // matches but whose credits DON'T include the claimed artist usually means
  // the LLM mis-attributed or mis-spelled the artist (Korean↔romanized names
  // are the big class). Remember the best such candidate so a final
  // not_found can say "같은 제목이 X 명의로 존재". Karaoke/tribute noise is
  // excluded — suggesting "Ameritz Karaoke" would mislead the supplement.
  // Ranking: claimed-album phrase match first, then popularity.
  let hint: {
    artist: string
    track: string
    album: string
    year: number | null
    albumMatch: boolean
    popularity: number
  } | null = null

  // 정확 통과 후보를 모아 페이지 안에서 가장 깨끗한 판을 고른다: 제목에 벗겨낸 꼬리가 없는
  // 후보(앨범 버전 "Tightrope (feat. Big Boi)")가 "- Big Boi Vocal Edit"/"- Radio Edit"보다 앞,
  // 그다음 인기. Spotify 순서상 에디트/싱글판이 먼저 오는 일이 잦아서(2026-08-16 #250/#251).
  const strictHits: (MatchOk & { clean: boolean; popularity: number })[] = []
  const pushHit = (m: MatchOk) => {
    const raw = m.hit.name
    // clean = 대시 꼬리(" - Radio Edit", " - Remaster")가 없는 제목. 괄호 feat 표기는 정식 제목의 일부라 감점하지 않는다.
    strictHits.push({ ...m, clean: !/\s+-\s+/.test(raw), popularity: m.hit.popularity })
  }
  for (const cand of items) {
    const found = findCredit(cand, wants)
    if (!found) {
      const candForms = titleForms(cand.name)
      const firstArtist = cand.artists[0]?.name
      if (
        firstArtist &&
        claimTitle.full.length &&
        titleMatch(claimTitle, candForms) !== null &&
        !isNoiseCandidate(cand)
      ) {
        const candAlbum = normalizeForMatch(cand.album?.name ?? '')
        const albumMatch =
          !!wantAlbum &&
          (containsPhrase(candAlbum, wantAlbum) ||
            containsPhrase(wantAlbum, candAlbum))
        const better =
          hint === null ||
          (albumMatch && !hint.albumMatch) ||
          (albumMatch === hint.albumMatch && cand.popularity > hint.popularity)
        if (better) {
          hint = {
            artist: firstArtist,
            track: cand.name,
            album: cand.album?.name ?? '',
            year: yearOf(cand.album?.release_date),
            albumMatch,
            popularity: cand.popularity,
          }
        }
      }
      continue
    }
    const { credit } = found

    const candYear = yearOf(cand.album?.release_date)

    const titleRelax = claimTitle.full.length ? titleMatch(claimTitle, titleForms(cand.name)) : []
    if (titleRelax === null) {
      failAt('title_mismatch', cand, candYear)
      continue
    }
    const relaxed: RelaxKind[] = [...found.relaxed, ...titleRelax]

    const candAlbum = normalizeForMatch(cand.album?.name ?? '')
    const candAlbumAnd = normalizeForMatchAnd(cand.album?.name ?? '')
    const albumRaw = cand.album?.name ?? ''
    // partial contains in either direction (LLM may give shorter or longer),
    // but only at token boundaries — "war" ⊄ "warchild". &↔and는 변형쌍으로.
    const albumMatched =
      !wantAlbum ||
      containsPhrase(candAlbum, wantAlbum) ||
      containsPhrase(wantAlbum, candAlbum) ||
      containsPhrase(candAlbumAnd, wantAlbumAnd) ||
      containsPhrase(wantAlbumAnd, candAlbumAnd)
    if (!albumMatched) {
      failAt('album_mismatch', cand, candYear)
      // weak 포함 일치(주장이 크레딧 중간/끝, 역포함)는 album까지 맞을 때만 정체성이다 —
      // "DJ Buddy Holly"·피처링 커버가 에디션 선택으로 새는 문을 막는다.
      if (!found.weak) identSink?.push({ cand, credit, candYear, albumMatched: false, relaxed })
      continue
    }

    if (candYear !== null && Math.abs(candYear - target.year) > 2) {
      const graceableReissue =
        candYear > target.year &&
        REISSUE_ALBUM_RE.test(albumRaw) &&
        !COMPILATION_ALBUM_RE.test(albumRaw)
      if (!graceableReissue) {
        failAt('year_mismatch', cand, candYear)
        identSink?.push({ cand, credit, candYear, albumMatched: true, relaxed })
        continue
      }
      pushHit({ hit: cand, credit, displayYear: target.year, relaxed })
      continue
    }

    pushHit({ hit: cand, credit, displayYear: candYear, relaxed })
  }
  if (strictHits.length > 0) {
    const best = strictHits.sort(
      (x, y) =>
        x.relaxed.length - y.relaxed.length ||
        Number(y.clean) - Number(x.clean) ||
        y.popularity - x.popularity
    )[0]
    return { hit: best.hit, credit: best.credit, displayYear: best.displayYear, relaxed: best.relaxed }
  }

  // Attach the repair hint only when the failure IS artist-stage: a deeper
  // failure means the artist matched somewhere, so an alternate-artist hint
  // would be noise.
  if (bestFail.reason === 'not_found' && hint) {
    bestFail = {
      ok: false,
      reason: 'not_found',
      nearest: {
        artist: hint.artist,
        track: hint.track,
        album: hint.album,
        year: hint.year,
      },
    }
  }

  return bestFail
}

// --- Edition selection ---------------------------------------------------------
// 정체성(artist+title)은 확인됐는데 주장한 album/year와 다른 후보들만 남았을 때,
// 거절하는 대신 어떤 에디션을 틀지 고른다. 할루시네이션 노출 금지가 지키는 건
// "그 곡이 실재하고 LLM이 뜻한 곡인가"이고, album/year는 LLM의 메타데이터 기억이라
// 틀려도 곡의 정체성이 흔들리지 않는다(2026-08-16 실측: 탈락의 절반 이상이 이 클래스 —
// 1940~60년대 싱글·사후 컴필·OST 전용 곡은 "첫 정규 앨범 + 오리지널 연도"로는
// 구조적으로 통과가 불가능했다). 순서:
//   (a) album 일치·연도만 다름 → 수락(year_grace).
//   (b) 그 밖의 에디션 — 1st 크레딧·비라이브·비정크만 놓고, 정확 일치 후보 우선 → 인기(Spotify
//       popularity) → album 타입(album>single>기타) → |Δ| 순으로 하나(edition / 컴필이면 edition_comp).
//       인기를 앞세우는 이유: 같은 제목의 여러 판 중 사람들이 실제로 트는 판이 그 곡의 정본에
//       가장 가깝고, 무명 아카펠라 편곡·그레이 컴필이 정규판을 이기지 못하게 하기 위해서다.
//   표시 연도: 컴필/리이슈거나 주장보다 10년 이상 늦은 판이면 주장(오리지널) 연도, 아니면 후보
//   연도(LLM 연도 오기로 본다). 컴필은 주장 연도 ≤ 후보 연도+2 일 때만(더 이른 컴필은 다른 곡).
// 2nd 크레딧 콜라보와 weak 포함 일치는 (b)에서 제외 — 피처링 커버("Playing For Change feat. X")·
// "DJ Buddy Holly"가 원곡 대신 뜨는 문을 막는다. 라이브/방송/카라오케/연도범위 아카이브 앨범 제외.
// 잔여 위험: 제목이 같은 재녹음(같은 아티스트, 다른 시기)이 정규판 대신 뜨는 것 —
// pipeline_stats.verify.relaxed로 세고 문제 클래스가 보이면 조인다.
const YEAR_GRACE_ORIGINAL_DELTA = 10

function chooseEdition(
  pool: IdentityHit[],
  target: VerifyTarget
): (MatchOk & { canonicalized: 'album' | 'year' }) | null {
  const delta = (h: IdentityHit) =>
    h.candYear === null ? Number.POSITIVE_INFINITY : Math.abs(h.candYear - target.year)
  const firstCredit = (h: IdentityHit) => h.cand.artists[0]?.id === h.credit.id
  const displayYear = (h: IdentityHit) => {
    const cy = h.candYear
    if (cy === null) return null
    const showClaimed =
      target.year < cy && (isCompLike(h.cand) || cy - target.year >= YEAR_GRACE_ORIGINAL_DELTA)
    return showClaimed ? target.year : cy
  }

  // (a) album 일치
  const a = pool
    .filter((h) => h.albumMatched)
    .sort(
      (x, y) =>
        x.relaxed.length - y.relaxed.length ||
        Number(isLiveish(x.cand)) - Number(isLiveish(y.cand)) ||
        delta(x) - delta(y) ||
        y.cand.popularity - x.cand.popularity
    )[0]
  if (a) {
    return {
      hit: a.cand,
      credit: a.credit,
      displayYear: displayYear(a),
      relaxed: [...a.relaxed, 'year_grace'],
      canonicalized: 'year',
    }
  }

  // (b) 그 밖의 에디션
  const typeRank = (h: IdentityHit) => {
    const t = h.cand.album?.album_type
    return t === 'album' ? 0 : t === 'single' ? 1 : 2
  }
  const b = pool
    .filter(
      (h) =>
        firstCredit(h) &&
        !isLiveish(h.cand) &&
        !JUNK_ALBUM_RE.test(h.cand.album?.name ?? '') &&
        (!isCompLike(h.cand) || h.candYear === null || target.year <= h.candYear + 2)
    )
    .sort(
      (x, y) =>
        x.relaxed.length - y.relaxed.length ||
        y.cand.popularity - x.cand.popularity ||
        typeRank(x) - typeRank(y) ||
        delta(x) - delta(y)
    )[0]
  if (b) {
    return {
      hit: b.cand,
      credit: b.credit,
      displayYear: displayYear(b),
      relaxed: [...b.relaxed, isCompLike(b.cand) ? 'edition_comp' : 'edition'],
      canonicalized: 'album',
    }
  }
  return null
}

/**
 * Verify an LLM-proposed (artist, track, album, year) tuple actually exists on
 * Spotify.
 *
 * 정체성 게이트(artist + title)는 정확 일치가 원칙이고 완화는 결정적 규칙 몇 개뿐
 * (RELAX_KINDS 참조). album/year는 정체성이 확인된 뒤 "어떤 에디션을 틀지"의 문제라
 * 주장과 다르면 거절하지 않고 chooseEdition으로 고른다(canonicalized/relaxed로 계측).
 *
 * Retrieval tiers: strict field-filtered query → relaxed free-text → (album 불일치면)
 * album 필드 rescue → (아티스트를 못 찾았으면) 아티스트 엔티티 해석 + 재검색 1회.
 * 각 tier는 잔여 시간(deadlineMs)이 있을 때만 돈다.
 *
 * Returns the canonical Spotify track (+ upserts artist/track rows unless dryRun)
 * on match, a typed failure (with the nearest same-artist candidate when known) on
 * mismatch. Throws on Spotify infra errors (429/5xx/timeout) — the caller
 * distinguishes those from "track doesn't exist".
 */
export async function verifyTrack(
  target: VerifyTarget,
  opts?: {
    signal?: AbortSignal
    /** Absolute epoch-ms cap (the curator hard cap). The extra tiers
     * (relaxed query, album rescue, entity) each cost up to one 10s request in
     * the worst case, so they only run while enough runway remains — a
     * supplement pass late in the budget degrades to single-tier verification
     * instead of blowing the cap. */
    deadlineMs?: number
    /** true면 통과해도 DB upsert를 하지 않는다 — scripts/verify-regress.ts(회귀 픽스처)용. */
    dryRun?: boolean
  }
): Promise<VerifyResult> {
  const runway = (needMs: number) =>
    opts?.deadlineMs === undefined || opts.deadlineMs - Date.now() > needMs
  // Per-tier runway: one worst-case search (10s) + slack.
  const TIER_RUNWAY_MS = 12_000

  const searchCandidates = async (
    q: string
  ): Promise<SpotifyTrackWithPopularity[]> => {
    const resp = await spotifyFetch<{
      tracks: SpotifyPagedResponse<SpotifyTrackWithPopularity>
    }>(`/v1/search?q=${encodeURIComponent(q)}&type=track&limit=25`, {
      signal: opts?.signal,
    })
    return resp?.tracks.items ?? []
  }

  const acceptHit = async (
    m: MatchOk,
    canonicalized?: 'album' | 'year'
  ): Promise<VerifyResult> => {
    const cand = m.hit
    // Match. Upsert artist BEFORE track — tracks.artist_id has a FK to
    // artists.id, so these two writes must stay ordered (parallelizing them
    // risks the track insert hitting the FK before the artist row commits).
    // NOTE: the DB stays canonical (tracks.artist_id = first credit via
    // upsert.ts); only the returned VerifiedTrack carries the matched credit.
    if (!opts?.dryRun) {
      await upsertArtistsFromTracks([cand])
      await upsertTracks([cand])
    }
    return {
      ok: true,
      ...(canonicalized ? { canonicalized } : {}),
      ...(m.relaxed.length ? { relaxed: [...new Set(m.relaxed)] } : {}),
      track: {
        id: cand.id,
        name: cand.name,
        artistId: m.credit.id,
        artistName: m.credit.name,
        allArtistIds: cand.artists.map((a) => a.id),
        album: cand.album?.name ?? '',
        year: m.displayYear,
        spotifyUrl: cand.external_urls?.spotify ?? null,
        previewUrl: cand.preview_url ?? null,
        // Same selection as upsert.ts: index 1 is ~300px (640/300/64), the
        // right size for small recommendation thumbnails without serving a
        // giant 640.
        coverUrl:
          cand.album?.images?.[1]?.url ?? cand.album?.images?.[0]?.url ?? null,
      },
    }
  }

  const queries = [
    `track:"${dq(target.track)}" artist:"${dq(target.artist)}"`,
    `${target.track} ${target.artist}`,
  ]

  let bestFail: VerifyFail = { ok: false, reason: 'not_found' }
  const keepDeeper = (res: VerifyFail) => {
    const d = FAIL_DEPTH[res.reason]
    const cur = FAIL_DEPTH[bestFail.reason]
    // Same depth: prefer the one carrying a nearest hint — tier 2 often finds
    // the repair hint that tier 1's stricter query couldn't surface.
    if (d > cur || (d === cur && !bestFail.nearest && res.nearest)) {
      bestFail = res
    }
  }

  const wants = buildArtistWants(target.artist)
  // 정체성 통과·표기 불일치 후보는 tier 전체에 걸쳐 모은다(에디션 선택은 풀 전체를 본다).
  const identSink: IdentityHit[] = []
  // 이미 받은 페이지 — 엔티티 해석 뒤 재판정에 재사용(추가 콜 0).
  const pages: SpotifyTrackWithPopularity[][] = []
  const seenIds = new Set<string>()

  for (let tier = 0; tier < queries.length; tier++) {
    if (tier > 0 && !runway(TIER_RUNWAY_MS)) break
    const items = await searchCandidates(queries[tier])
    pages.push(items)
    const res = matchCandidates(items, target, wants, identSink)
    if ('hit' in res) return acceptHit(res)
    keepDeeper(res)

    // The relaxed tier only helps when the strict query couldn't surface the
    // right candidate at all — either nobody by this artist (query
    // brittleness) or only differently-titled tracks (the field filter's
    // fuzzy title notion missed the canonical version). If artist+title DID
    // match and album/year mismatched, tier 2 would return the same tracks.
    if (res.reason !== 'not_found' && res.reason !== 'title_mismatch') break
  }

  // Rescue tier: an album_mismatch means the artist+title exist but every
  // candidate carried the wrong album — typically compilations crowding out
  // the studio album in generic search ranking. One album-filtered query
  // surfaces the proper edition if it exists. Same match rule applies.
  if (bestFail.reason === 'album_mismatch' && runway(TIER_RUNWAY_MS)) {
    const items = await searchCandidates(
      `track:"${dq(target.track)}" artist:"${dq(target.artist)}" album:"${dq(target.album)}"`
    )
    pages.push(items)
    const res = matchCandidates(items, target, wants, identSink)
    if ('hit' in res) return acceptHit(res)
    keepDeeper(res)
  }

  // Entity tier: 아티스트를 문자열로는 못 맞췄다(not_found). Spotify 아티스트
  // 검색으로 엔티티를 풀고(로마자·스타일 표기) 이미 받은 페이지를 ID 기준으로
  // 재판정한다. 페이지에 그 엔티티의 후보가 하나도 없었으면 정식 이름으로 1회 재검색.
  if (bestFail.reason === 'not_found' && runway(TIER_RUNWAY_MS)) {
    const ent = await resolveArtistEntities(target.artist, opts?.signal)
    if (ent.ids.length > 0) {
      const wantsWithIds = buildArtistWants(target.artist, ent.ids)
      const idSet = new Set(ent.ids)
      const all: SpotifyTrackWithPopularity[] = []
      for (const page of pages) {
        for (const c of page) {
          if (!seenIds.has(c.id)) {
            seenIds.add(c.id)
            all.push(c)
          }
        }
      }
      const res = matchCandidates(all, target, wantsWithIds, identSink)
      if ('hit' in res) return acceptHit(res)
      keepDeeper(res)
      const hadEntityCandidate = all.some((c) => c.artists.some((a) => idSet.has(a.id)))
      if (!hadEntityCandidate && runway(TIER_RUNWAY_MS)) {
        const items = await searchCandidates(
          `track:"${dq(target.track)}" artist:"${dq(ent.names[0])}"`
        )
        const res2 = matchCandidates(items, target, wantsWithIds, identSink)
        if ('hit' in res2) return acceptHit(res2)
        keepDeeper(res2)
      }
    }
  }

  // Edition selection — 정체성은 확인됐고 album/year만 주장과 다른 후보 중에서 고른다.
  const edition = chooseEdition(identSink, target)
  if (edition) return acceptHit(edition, edition.canonicalized)

  return bestFail
}

// --- Artist catalog (supplement grounding) -------------------------------------
export type ArtistCatalog = {
  /** Spotify 크레딧 표기(가장 많이 나온 것) — 프롬프트에 "이 표기로 내라"의 근거 */
  credit: string
  /** 인기순 상위 곡 (제목 중복 제거) */
  tracks: { title: string; album: string; year: number | null; popularity: number }[]
}

/**
 * 주장 아티스트의 실제 Spotify 곡 목록(인기순 상위 N). 보충 콜 프롬프트에 넣어
 * LLM이 제목 오기("Lucid"→"Lucid Dream")·영문 제목("파도"→"The Wave")을 실제 목록에서
 * 고르게 하는 근거다. 검색 1회(+엔티티 해석 캐시 미스면 1회). 실패하면 null — 절대 throw 안 함.
 * Spotify는 아티스트별 전곡 엔드포인트가 없어 `artist:` 필드 검색 50개로 근사한다
 * (다작 아티스트의 딥컷은 빠질 수 있다 — 그래도 LLM이 틀리는 곡은 대개 알려진 곡이다).
 */
export async function fetchArtistCatalog(
  artist: string,
  opts?: { signal?: AbortSignal; limit?: number }
): Promise<ArtistCatalog | null> {
  const limit = opts?.limit ?? 30
  try {
    const [ent, resp] = await Promise.all([
      resolveArtistEntities(artist, opts?.signal),
      spotifyFetch<{ tracks: SpotifyPagedResponse<SpotifyTrackWithPopularity> }>(
        `/v1/search?q=${encodeURIComponent(`artist:"${dq(artist)}"`)}&type=track&limit=50`,
        { signal: opts?.signal }
      ),
    ])
    const items = resp?.tracks.items ?? []
    const wants = buildArtistWants(artist, ent.ids)
    const byTitle = new Map<string, { title: string; album: string; year: number | null; popularity: number }>()
    const creditCount = new Map<string, number>()
    for (const c of items) {
      const found = findCredit(c, wants)
      if (!found || found.weak) continue
      if (isNoiseCandidate(c) || isLiveish(c)) continue
      creditCount.set(found.credit.name, (creditCount.get(found.credit.name) ?? 0) + 1)
      const key = normalizeForMatch(stripVersionNoise(c.name))
      const prev = byTitle.get(key)
      if (!prev || c.popularity > prev.popularity) {
        byTitle.set(key, {
          title: c.name,
          album: c.album?.name ?? '',
          year: yearOf(c.album?.release_date),
          popularity: c.popularity,
        })
      }
    }
    if (byTitle.size === 0) return null
    const credit = [...creditCount.entries()].sort((a, b) => b[1] - a[1])[0][0]
    const tracks = [...byTitle.values()].sort((a, b) => b.popularity - a.popularity).slice(0, limit)
    return { credit, tracks }
  } catch {
    return null
  }
}
