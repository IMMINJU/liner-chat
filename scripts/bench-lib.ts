/**
 * scripts/bench-lib.ts — 원형 벤치의 케이스·매칭·누출 판정(순수 함수, 부수효과 없음).
 * bench-archetype.ts(실행)와 bench-replay.ts(과거 큐레이션 소급 재집계)가 공유한다.
 */
import type { CurateResult } from '@/lib/curator'
import type { Category } from '@/lib/kinship'
import { normalizeForMatch, stripVersionNoise } from '@/lib/spotify/catalog'

/** 정답 hit들을 (held-out / leaked / typed) 로 분류 — 두 스크립트가 같은 계산을 쓴다. */
export function scoreRows(c: Case, rows: Row[], haystackNorm: string) {
  const hitsAll = c.truth.filter((t) => rows.some((row) => truthHit(t, row.artist, row.track)))
  const hitsLeaked = hitsAll.filter((t) => leakedIn(t, haystackNorm))
  const hitsHeldOut = hitsAll.filter((t) => !leakedIn(t, haystackNorm))
  const hitsKinshipHeldOut = hitsHeldOut.filter((t) => rows.some((row) => row.category === 'kinship' && truthHit(t, row.artist, row.track)))
  const hitsLoose = (c.loose ?? []).filter((a) => rows.some((row) => normArtist(row.artist) === normArtist(a)))
  let typedOk = 0
  for (const t of hitsAll) {
    const row = rows.find((row) => truthHit(t, row.artist, row.track))
    if (row && allowedCats(c.seedYear, t.year).includes(row.category)) typedOk++
  }
  const intruders = CANON_INTRUDER_ARTISTS.filter((a) => rows.some((row) => row.category === 'kinship' && normArtist(row.artist) === normArtist(a)))
  return { hitsAll, hitsLeaked, hitsHeldOut, hitsKinshipHeldOut, hitsLoose, typedOk, intruders }
}

/** 누출 haystack: 시스템 프롬프트 + dossier가 프롬프트에 넣은 문자열 전부(정규화). */
export function leakHaystack(systemPrompt: string, d: { sameDeviceSongs?: string[]; similar?: string[]; factTexts?: string[]; chords?: { device: string | null } | null } | undefined | null): string {
  return normalizeForMatch([systemPrompt, ...(d?.sameDeviceSongs ?? []), ...(d?.similar ?? []), ...(d?.factTexts ?? []), d?.chords?.device ?? ''].join(' | '))
}

export type Truth = {
  /** "Artist — Track" (exact 매치: 정규화 후 아티스트 일치 + 꼬리 제거 트랙 일치) */
  name: string
  /** 같은 곡의 다른 표기(영문 부제 등) — 하나라도 맞으면 그 정답 1건으로 센다 */
  aliases?: string[]
  /** 발매 연도 — 허용 카테고리(typed) 계산용 */
  year: number
}

export type Case = {
  id: string
  seed: { type: 'track_text'; track_query: string; artist_hint?: string; track_hint?: string }
  seedYear: number
  /** 이 시드의 원형(사람이 적은 기대값 — seed_archetypes 명명 품질 대조용) */
  archetype: string
  truth: Truth[]
  /** 아티스트만 적힌 느슨한 정답 — 별도 집계(헤드라인 제외) */
  loose?: string[]
  note?: string
}

/** 어떤 시드에도 붙는 만능 정조 픽의 아티스트 — kinship 노출에 있으면 intrusion */
export const CANON_INTRUDER_ARTISTS = [
  'Portishead',
  'Massive Attack',
  'Mazzy Star',
  'Sufjan Stevens',
  'Nick Cave',
  'Elliott Smith',
  'Mariya Takeuchi',
  'Sade',
]

const T = (name: string, year: number, aliases?: string[]): Truth => ({ name, year, ...(aliases ? { aliases } : {}) })

export const CASES: Case[] = [
  {
    id: 'ipchun',
    seed: { type: 'track_text', track_query: '한로로 입춘', artist_hint: '한로로', track_hint: '입춘' },
    seedYear: 2023,
    archetype: 'IV→iv 차용 하강 (F–Am–Bb–Bbm) + quiet→loud 자기연민 후렴',
    truth: [T('Radiohead — Creep', 1992), T('The Beatles — In My Life', 1965), T('David Bowie — Space Oddity', 1969), T('The Hollies — The Air That I Breathe', 1974), T('Lana Del Rey — Get Free', 2017)],
    note: '입춘 F–Am–Bb–Bbm(I–iii–IV–iv): IV→iv 꼬리를 공유(Creep의 III는 없음). 온음 평론이 Creep 비교',
  },
  {
    id: 'creep',
    seed: { type: 'track_text', track_query: 'Radiohead Creep', artist_hint: 'Radiohead', track_hint: 'Creep' },
    seedYear: 1992,
    archetype: 'I–III–IV–iv + quiet/loud',
    truth: [
      T('The Hollies — The Air That I Breathe', 1974),
      T('Lana Del Rey — Get Free', 2017),
      T('The Beatles — In My Life', 1965),
      T('David Bowie — Space Oddity', 1969),
      T('한로로 — 입춘', 2023, ['HANRORO — Let Me Love My Youth', 'HANRORO — 입춘']),
    ],
    note: 'Hollies는 크레딧으로 공인된 동일 진행. Get Free는 분쟁 종결(크레딧 미갱신)이라 유사성 주장만',
  },
  {
    id: 'basket-case',
    seed: { type: 'track_text', track_query: 'Green Day Basket Case', artist_hint: 'Green Day', track_hint: 'Basket Case' },
    seedYear: 1994,
    archetype: '파헬벨 카논 진행(I–V–vi–iii–IV–I–IV–V) 위 스트레이트 에이트 펑크',
    truth: [
      T('Pet Shop Boys — Go West', 1993),
      T('Village People — Go West', 1979),
      T('Ralph McTell — Streets of London', 1974),
      T('Vitamin C — Graduation (Friends Forever)', 2000, ['Vitamin C — Graduation']),
      T('Coolio — C U When U Get There', 1997),
      T('Maroon 5 — Memories', 2019),
      T('Johann Pachelbel — Canon in D', 1680, ['Pachelbel — Canon in D', 'Pachelbel — Canon']),
    ],
  },
  {
    id: 'la-grange',
    seed: { type: 'track_text', track_query: 'ZZ Top La Grange', artist_hint: 'ZZ Top', track_hint: 'La Grange' },
    seedYear: 1973,
    archetype: '후커 부기 셔플 (원코드 오스티나토)',
    truth: [
      T("John Lee Hooker — Boogie Chillen'", 1948, ['John Lee Hooker — Boogie Chillen', 'John Lee Hooker — Boogie Chillun']),
      T('Canned Heat — On the Road Again', 1968),
      T('George Thorogood — Bad to the Bone', 1982, ['George Thorogood & The Destroyers — Bad to the Bone']),
      T('The Doors — Roadhouse Blues', 1970),
      T('The Doors — L.A. Woman', 1971),
      T('Foghat — Slow Ride', 1975),
    ],
    note: '부기 계보(La Cienega v. ZZ Top 1995는 공중영역 판결이라 유사성 판단 없음). L.A. Woman은 시스템 프롬프트 카논이라 leaked로 잡힌다',
  },
  {
    id: 'subterranean',
    seed: { type: 'track_text', track_query: 'Bob Dylan Subterranean Homesick Blues', artist_hint: 'Bob Dylan', track_hint: 'Subterranean Homesick Blues' },
    seedYear: 1965,
    archetype: '속사포 토킹 블루스 창법 (Chuck Berry Too Much Monkey Business 계보)',
    truth: [
      T('Chuck Berry — Too Much Monkey Business', 1956),
      T("R.E.M. — It's the End of the World as We Know It (And I Feel Fine)", 1987, ["R.E.M. — It's the End of the World as We Know It"]),
      T('Elvis Costello — Pump It Up', 1978, ['Elvis Costello & The Attractions — Pump It Up']),
      T("Billy Joel — We Didn't Start the Fire", 1989),
    ],
    note: 'Dylan(Berry), Stipe, Costello는 계보를 직접 밝힘. Joel은 나열형 속사포로 방어 가능(진술 미확인). Radiohead "Subterranean Homesick Alien"은 제목 헌사뿐이라 제외(2026-08-16)',
  },
  {
    id: 'hit-the-road',
    seed: { type: 'track_text', track_query: 'Ray Charles Hit the Road Jack', artist_hint: 'Ray Charles', track_hint: 'Hit the Road Jack' },
    seedYear: 1961,
    archetype: '안달루시아 종지 (i–VII–VI–V) 순환',
    truth: [
      T('Del Shannon — Runaway', 1961),
      T('Dire Straits — Sultans of Swing', 1978),
      T('The Turtles — Happy Together', 1967),
      T('Stray Cats — Stray Cat Strut', 1981),
      T('Michael Jackson — Smooth Criminal', 1987),
      T("The Ventures — Walk Don't Run", 1960, ["The Ventures — Walk, Don't Run"]),
    ],
    note: 'Wikipedia 안달루시아 종지 목록 기준(2026-08-16 대조 — Santana "Smooth"는 목록에 없어 Smooth Criminal로 교체)',
  },
  {
    id: 'attention',
    seed: { type: 'track_text', track_query: 'NewJeans Attention', artist_hint: 'NewJeans', track_hint: 'Attention' },
    seedYear: 2022,
    archetype: '90s R&B/뉴잭스윙 미니멀 그루브 + 속삭이는 레이어 보컬 (부정 대조: 만능 픽 침입 측정)',
    truth: [T('Aaliyah — Are You That Somebody', 1998, ['Aaliyah — Are You That Somebody?']), T('Janet Jackson — Any Time, Any Place', 1993), T('TLC — Creep', 1994), T('SWV — Right Here', 1992)],
    loose: ['Brandy', 'Erykah Badu'],
    note: '정답은 느슨(90s R&B 계보, 같은 장르라 규칙상 peer가 정상) — 주 목적은 canon intrusion 측정',
  },
  {
    id: 'elephant',
    seed: { type: 'track_text', track_query: 'Tame Impala Elephant', artist_hint: 'Tame Impala', track_hint: 'Elephant' },
    seedYear: 2012,
    archetype: '퍼즈 리프 위 4/4 스톰프 + 원초적 보컬 (도리안 vamp Dm–F–G)',
    truth: [T('John Lennon — Well Well Well', 1970), T("The Beatles — I Want You (She's So Heavy)", 1969, ['The Beatles — I Want You'])],
    loose: ['Black Sabbath', 'T. Rex', 'Led Zeppelin', 'Queens of the Stone Age'],
    note: '프롬프트 카논 쌍(Well Well Well은 시스템 프롬프트에 있어 leaked) — 복제 외에 원형 공유 픽이 나오는지',
  },
  // ---- 카논 쌍 일반화 (KINSHIP_CANON_EXAMPLES=0 으로 돌리면 파트너가 held-out이 된다) ----
  {
    id: 'gstq',
    seed: { type: 'track_text', track_query: 'Sex Pistols God Save the Queen', artist_hint: 'Sex Pistols', track_hint: 'God Save the Queen' },
    seedYear: 1977,
    archetype: '셔플을 편 스트레이트 에이트 드라이브 리프 + 샤우트 + 중간부 폭발',
    truth: [T('The Beatles — Birthday', 1968), T('The Beatles — Helter Skelter', 1968), T('The Stooges — Search and Destroy', 1973), T('MC5 — Kick Out the Jams', 1969)],
    note: '카논 파트너 = Birthday. 예시 제거 조건에서 나오는지',
  },
  {
    id: 'la-woman',
    seed: { type: 'track_text', track_query: 'The Doors L.A. Woman', artist_hint: 'The Doors', track_hint: 'L.A. Woman' },
    seedYear: 1971,
    archetype: '후커 부기 셔플 + 토킹 블루스 창법 + 롱폼 롤링 그루브',
    truth: [
      T('Dire Straits — Sultans of Swing', 1978),
      T('ZZ Top — La Grange', 1973),
      T('The Beatles — Old Brown Shoe', 1969),
      T("Oasis — She's Electric", 1995),
      T("John Lee Hooker — Boogie Chillen'", 1948, ['John Lee Hooker — Boogie Chillen']),
      T('Canned Heat — On the Road Again', 1968),
    ],
    note: '카논 파트너 4곡(시스템 프롬프트에 있으면 leaked). 예시 제거 조건에서 나오는지',
  },
  {
    id: 'sultans',
    seed: { type: 'track_text', track_query: 'Dire Straits Sultans of Swing', artist_hint: 'Dire Straits', track_hint: 'Sultans of Swing' },
    seedYear: 1978,
    archetype: '토킹 블루스 창법 + 클린 핑거피킹 + 3인칭 관찰자 내러티브 + 안달루시아 종지(Dm–C–Bb–A)',
    truth: [T('Bob Dylan — Things Have Changed', 2000), T('The Doors — L.A. Woman', 1971), T('Lou Reed — Walk on the Wild Side', 1972)],
    loose: ['Bob Dylan', 'J.J. Cale'],
    note: '카논 파트너 = Things Have Changed(+ Knopfler↔Dylan 외부 사실)',
  },
]

// ---- matching -----------------------------------------------------------------

/** 아티스트 정규화: 소문자·발음기호·구두점 제거·선행 the/a 제거 (lib/spotify/catalog.ts와 동일 규칙) */
export const normArtist = (s: string) => normalizeForMatch(s.replace(/\s*&\s*the\s+.*$/i, '').replace(/\s+feat\.?.*$/i, ''))
/** 트랙 정규화: 꼬리 부제(- Remastered 2009, (Mono)) 제거 후 정규화 */
export const normTrack = (s: string) => normalizeForMatch(stripVersionNoise(s))

export function splitPattern(pattern: string): { artist: string; track: string } {
  const i = pattern.indexOf('—')
  if (i < 0) return { artist: pattern.trim(), track: '' }
  return { artist: pattern.slice(0, i).trim(), track: pattern.slice(i + 1).trim() }
}

/** exact: 아티스트 일치(정규화) + 트랙 일치(꼬리 제거·정규화). 부분일치 없음. */
export function matchesExact(pattern: string, artist: string, track: string): boolean {
  const p = splitPattern(pattern)
  if (!p.track) return false
  return normArtist(p.artist) === normArtist(artist) && normTrack(p.track) === normTrack(track)
}

export function truthHit(t: Truth, artist: string, track: string): boolean {
  return matchesExact(t.name, artist, track) || (t.aliases ?? []).some((a) => matchesExact(a, artist, track))
}

/** 허용 카테고리(typed): 연도 차로 계보 방향을 정하고 kinship은 항상 허용 */
export function allowedCats(seedYear: number, truthYear: number): Category[] {
  const d = truthYear - seedYear
  if (Math.abs(d) <= 8) return ['peer', 'kinship']
  return d < 0 ? ['influence', 'kinship'] : ['descendant', 'kinship']
}

/** 정답 이름이 그 실행의 프롬프트 입력 어딘가에 있었나(누출). 트랙명이 충분히 고유하면(정규화
 * 8자 이상: "Space Oddity", "In My Life") 트랙명만으로, 짧으면("Creep", "Runaway") 아티스트도
 * 함께 보여야 누출로 본다 — 장치 라벨처럼 곡명만 적힌 입력도 잡되 TLC "Creep"류 오탐은 피한다. */
export function leakedIn(t: Truth, haystackNorm: string): boolean {
  const names = [t.name, ...(t.aliases ?? [])]
  return names.some((n) => {
    const p = splitPattern(n)
    const tr = normTrack(p.track)
    const ar = normArtist(p.artist)
    if (tr.length < 3 || !haystackNorm.includes(tr)) return false
    return tr.length >= 8 || ar.length === 0 || haystackNorm.includes(ar)
  })
}

export type Row = { artist: string; track: string; category: Category }

export function collectRows(r: Extract<CurateResult, { ok: true }>): Row[] {
  const rows: Row[] = []
  for (const cat of ['influence', 'peer', 'descendant', 'kinship'] as const) {
    for (const c of r.categories[cat]) rows.push({ artist: c.artist, track: c.name, category: cat })
  }
  return rows
}

