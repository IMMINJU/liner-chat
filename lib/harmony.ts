/*
 * 코드 이름 → 로마숫자 → 화성 장치. 순수 함수, 외부 의존 없음.
 *
 * 왜 코드로 하나: dossier(lib/dossier.ts)가 웹에서 코드 차트는 잘 가져오는데,
 * 로마숫자 분석은 LLM(Haiku)이 틀린다(2026-08-15 실측: F–Am–Bb–Bbm in F를
 * "I–vi–VII–vii"로, Dm–F–G in D dorian을 "i–V–VI"로). 코드명+키에서 로마숫자를
 * 뽑는 건 결정적 산수라 여기서 하고, LLM에는 결과만 준다. 장치 판별도 소수의
 * 널리 알려진 패턴만 규칙으로 잡는다 — 잡히면 "장치: …"로 프롬프트에 들어가고,
 * 안 잡히면 로마숫자만 준다(과잉 해석 금지).
 *
 * 2026-08-16 교차검증 후 수정(각도3 S3/S4/S8/S14/S15, codex R2):
 *   - parseKey는 문자열 앞에 앵커한다("Key: G major"의 'e'를 잡아 E major로 읽던 오탐).
 *   - 출처 키의 tonic 화음이 없으면 먼저 상대조(장↔단)를 시도하고, 그래도 없을 때만
 *     첫 코드로 추정하며 keyGuessed=true → 호출자는 장치를 "추정"으로만 다룬다
 *     (Dm–G–Em–Am | C major → D minor 추정 → 도리안 vamp 오탐이 실제로 났다).
 *   - 도리안 vamp는 i↔IV 인접(순환 포함) + 고유 화음 ≤3일 때만.
 *   - I–V–vi–IV와 단조 i–VI–III–VII은 같은 루프의 상대조 회전이라 한 장치로 합친다.
 *   - 대문자 M(CM7=메이저 7th)을 단조로 읽던 것, "F-Am-Bb" ASCII 하이픈 미분리 수정.
 *   - 장치 이름에서 곡명·아티스트명을 뺐다("In My Life·Creep·Space Oddity형",
 *     "존 리 후커") — 라벨이 곧 후보 이름 주입이었고 벤치 정답과 겹쳤다.
 *
 * 범위 밖: 전조, 세컨더리 도미넌트 표기(V/vi 등 — III로만 표기), 텐션 분석.
 */

export type ChordQuality = 'maj' | 'min' | 'dim' | 'aug' | 'sus' | 'pow'

export type ParsedChord = {
  raw: string
  root: number // 0..11, C=0
  quality: ChordQuality
  bass?: number
}

const NOTE_INDEX: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4, 'E#': 5, F: 5, 'F#': 6,
  Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11, 'B#': 0,
}

/** "F7M", "Bbm", "Bm7(5-)", "C#m7b5", "Gsus4", "D/F#", "Am7", "Cmaj7", "CM7", "E°", "F+" */
export function parseChord(token: string): ParsedChord | null {
  const t = token.trim().replace(/♭/g, 'b').replace(/♯/g, '#')
  const m = t.match(/^([A-Ga-g])([#b]?)(.*)$/)
  if (!m) return null
  const rootName = m[1].toUpperCase() + (m[2] ?? '')
  const root = NOTE_INDEX[rootName]
  if (root === undefined) return null
  let rest = m[3] ?? ''
  let bass: number | undefined
  const slash = rest.match(/\/([A-Ga-g][#b]?)$/)
  if (slash) {
    const b = NOTE_INDEX[slash[1][0].toUpperCase() + (slash[1][1] ?? '')]
    if (b !== undefined) bass = b
    rest = rest.slice(0, rest.length - slash[0].length)
  }
  // 대문자 M은 메이저 7th 표기(CM7, AM9) — 소문자화하기 전에 확정한다
  // (예전엔 "M7"→"m7"로 내려가 단화음으로 읽혔다).
  if (/^M(?![a-z])/.test(rest)) return { raw: token.trim(), root, quality: 'maj', bass }
  const r = rest.toLowerCase()
  let quality: ChordQuality = 'maj'
  if (/^5$/.test(r)) quality = 'pow'
  else if (/dim|°|o(?![a-z])|m7\(?b5\)?|m7\(5-\)|ø/.test(r)) quality = 'dim'
  else if (/aug|\+/.test(r)) quality = 'aug'
  // 단화음 표지를 sus보다 먼저 본다 — "Cm7sus4"는 단화음 계열(예전엔 sus로 읽혀 단조 표지 소실).
  else if (/^m(?!aj)|^min|^-|^m7|^m9|^m6|^m\(|^m$/.test(r)) quality = 'min'
  else if (/sus/.test(r)) quality = 'sus'
  else quality = 'maj' // maj7, 7M, 7, add9, 6, 9 …
  return { raw: token.trim(), root, quality, bass }
}

export type ParsedKey = { tonic: number; mode: 'major' | 'minor' | 'dorian' | 'mixolydian' }

/**
 * "F major", "F", "Bb major", "D minor", "Dm", "D Dorian", "F# minor", "C major / A minor",
 * "Key: G major", "key of G". 문자열 앞에 앵커 — 산문("the key is F", "capo 2, key G")은
 * null을 돌려 호출자가 코드에서 추정하게 한다. tonic 글자는 대문자만(코드명 관례).
 */
export function parseKey(text: string | null | undefined): ParsedKey | null {
  if (!text) return null
  let t = text.replace(/♭/g, 'b').replace(/♯/g, '#').trim()
  t = t.replace(/^(?:key|tonality|조성|키)\s*(?:of|:|=|-)?\s*/i, '')
  const m = t.match(/^([A-G])([#b]?)\s*([A-Za-z]*)/)
  if (!m) return null
  const tonic = NOTE_INDEX[m[1] + (m[2] ?? '')]
  if (tonic === undefined) return null
  const modeRaw = (m[3] ?? '').toLowerCase()
  let mode: ParsedKey['mode']
  if (modeRaw === '' || modeRaw === 'major' || modeRaw === 'maj' || modeRaw === 'ionian') mode = 'major'
  else if (modeRaw === 'm' || modeRaw.startsWith('min') || modeRaw === 'aeolian') mode = 'minor'
  else if (modeRaw === 'dorian') mode = 'dorian'
  else if (modeRaw === 'mixolydian') mode = 'mixolydian'
  else return null // "G blues", "Gsomething" — 키 표기로 안 본다
  return { tonic, mode }
}

// 장조 기준 음정 → 도수 표기 (반음 단위). 단조는 자연단음계 기준.
const MAJOR_DEGREES: Record<number, string> = {
  0: 'I', 1: 'bII', 2: 'II', 3: 'bIII', 4: 'III', 5: 'IV', 6: '#IV', 7: 'V', 8: 'bVI', 9: 'VI', 10: 'bVII', 11: 'VII',
}
const MINOR_DEGREES: Record<number, string> = {
  0: 'I', 1: 'bII', 2: 'II', 3: 'III', 4: '#III', 5: 'IV', 6: '#IV', 7: 'V', 8: 'VI', 9: '#VI', 10: 'VII', 11: '#VII',
}

function numeralFor(chord: ParsedChord, key: ParsedKey): string {
  const interval = (chord.root - key.tonic + 12) % 12
  const table = key.mode === 'major' || key.mode === 'mixolydian' ? MAJOR_DEGREES : MINOR_DEGREES
  const base = table[interval] ?? '?'
  const acc = base.match(/^[b#]*/)?.[0] ?? ''
  const letters = base.slice(acc.length)
  switch (chord.quality) {
    case 'min':
      return acc + letters.toLowerCase()
    case 'dim':
      return acc + letters.toLowerCase() + '°'
    case 'aug':
      return acc + letters + '+'
    case 'sus':
      return acc + letters + 'sus'
    case 'pow':
      return acc + letters + '5'
    default:
      return acc + letters
  }
}

/** "F–Am–Bb–Bbm" 같은 문자열을 코드 토큰으로 자른다. 구분자: – — → , | ; 공백, 그리고
 * 코드 사이의 ASCII 하이픈("F-Am-Bb", 다음 글자가 A–G일 때만 — "C-7"의 단조 하이픈은 보존). */
export function splitChords(raw: string): string[] {
  return raw
    .replace(/\s*(→|->|>|–|—|,|\||;)\s*/g, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/(\S)-(?=[A-G])/g, '$1 ')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /^[A-Ga-g]/.test(s))
}

export type RomanAnalysis = {
  key: ParsedKey
  chords: ParsedChord[]
  numerals: string[]
  roman: string // "I–iii–IV–iv"
  devices: string[]
}

const isMajorish = (k: ParsedKey) => k.mode === 'major' || k.mode === 'mixolydian'

/** 장치 이름 상수 — dossier 렌더·DEVICE_EXEMPLARS 키·문서가 같은 문자열을 쓴다. */
export const DEVICE = {
  CREEP_LOOP: 'I–III–IV–iv 진행 (III 장화음 뒤 IV→iv 하강)',
  IV_iv: 'IV→iv 차용 하강 (장조 IV 뒤에 단조 iv로 내려앉는 마무리)',
  BORROWED_iv: '장조에서 단조 iv 차용',
  III_MAJOR: 'III 장화음(V/vi) — 장조에서 온음 위 장3화음',
  bVII: 'bVII 믹솔리디안 차용',
  bVI_bVII: 'bVI–bVII 차용 (에올리안 캐던스)',
  PACHELBEL: '파헬벨 캐논 진행 (I–V–vi–iii–IV…)',
  THREE_CHORD: '블루스/로큰롤 3코드 (I–IV–V)',
  BOOGIE: '블루스 부기 리프 (I 위 bIII–IV 움직임, 부기 셔플 계열)',
  FOUR_CHORD: '4코드 순환 (I–V–vi–IV 계열 — 단조 표기 i–VI–III–VII은 같은 루프의 상대조 회전)',
  FIFTIES: '50s 진행 (I–vi–IV–V)',
  ii_V_I: 'ii–V–I 종지',
  DORIAN_VAMP: '도리안 vamp (단조 i와 장조 IV의 교대)',
  ANDALUSIAN: '안달루시아 종지 (i–VII–VI–V)',
} as const

const DEVICE_RULES: { name: string; test: (n: string[], key: ParsedKey) => boolean }[] = [
  {
    name: DEVICE.CREEP_LOOP,
    test: (n) => joinHas(n, ['I', 'III', 'IV', 'iv']),
  },
  {
    name: DEVICE.IV_iv,
    test: (n, k) => isMajorish(k) && n.some((x, i) => x === 'IV' && n[i + 1] === 'iv'),
  },
  {
    name: DEVICE.BORROWED_iv,
    test: (n, k) => isMajorish(k) && n.includes('iv') && !n.some((x, i) => x === 'IV' && n[i + 1] === 'iv'),
  },
  {
    name: DEVICE.III_MAJOR,
    test: (n, k) => isMajorish(k) && n.includes('III') && !joinHas(n, ['I', 'III', 'IV', 'iv']),
  },
  {
    name: DEVICE.bVII,
    test: (n, k) => k.mode === 'major' && n.includes('bVII'),
  },
  {
    name: DEVICE.bVI_bVII,
    test: (n, k) => isMajorish(k) && n.some((x, i) => x === 'bVI' && n[i + 1] === 'bVII'),
  },
  {
    name: DEVICE.PACHELBEL,
    test: (n) => joinHas(n, ['I', 'V', 'vi', 'iii']),
  },
  {
    name: DEVICE.THREE_CHORD,
    test: (n) => {
      const u = new Set(n.map((x) => x.replace(/7$/, '')))
      return u.has('I') && u.has('IV') && u.has('V') && [...u].every((x) => ['I', 'IV', 'V'].includes(x))
    },
  },
  {
    name: DEVICE.BOOGIE,
    test: (n, k) => {
      if (!isMajorish(k)) return false
      const u = new Set(n)
      return u.has('I') && u.has('bIII') && u.has('IV') && [...u].every((x) => ['I', 'bIII', 'IV', 'V', 'bVII'].includes(x))
    },
  },
  {
    name: DEVICE.FOUR_CHORD,
    test: (n, k) =>
      (isMajorish(k) && rotationOf(n, ['I', 'V', 'vi', 'IV'])) ||
      (k.mode === 'minor' && rotationOf(n, ['i', 'VI', 'III', 'VII'])),
  },
  {
    name: DEVICE.FIFTIES,
    test: (n) => rotationOf(n, ['I', 'vi', 'IV', 'V']) || rotationOf(n, ['I', 'vi', 'ii', 'V']),
  },
  {
    name: DEVICE.ii_V_I,
    test: (n) => joinHas(n, ['ii', 'V', 'I']),
  },
  {
    // i와 IV가 (순환 포함) 붙어 있고 화음 종류가 3개 이하일 때만 — "vamp"는 두어 개
    // 화음의 교대다. 예전 규칙(i와 IV가 어디든 있으면)은 ii–V–iii–vi 같은 평범한
    // 장조 진행을 키 재추정 뒤 도리안으로 오판했다.
    name: DEVICE.DORIAN_VAMP,
    test: (n, k) => {
      if (!(k.mode === 'minor' || k.mode === 'dorian')) return false
      const u = new Set(n)
      if (u.size > 3 || !u.has('i') || !u.has('IV')) return false
      return n.some((x, i) => {
        const next = n[(i + 1) % n.length]
        return (x === 'i' && next === 'IV') || (x === 'IV' && next === 'i')
      })
    },
  },
  {
    name: DEVICE.ANDALUSIAN,
    test: (n, k) => k.mode === 'minor' && joinHas(n, ['i', 'VII', 'VI', 'V']),
  },
]

function joinHas(n: string[], seq: string[]): boolean {
  const s = '|' + n.join('|') + '|'
  return s.includes('|' + seq.join('|') + '|')
}

function rotationOf(n: string[], loop: string[]): boolean {
  const uniq = [...new Set(n)]
  if (uniq.length !== loop.length) return false
  const doubled = [...loop, ...loop]
  for (let i = 0; i < loop.length; i++) {
    const rot = doubled.slice(i, i + loop.length)
    if (rot.every((x, j) => uniq[j] === x)) return true
  }
  return false
}

export type KeySource = 'source' | 'relative' | 'guessed'

/**
 * 코드 문자열 + 키 → 로마숫자와 장치.
 * 키 결정 순서: ① 출처 키(tonic 화음이 코드에 있을 때) ② 출처 키의 상대조(장↔단)
 * ③ 첫 코드를 tonic으로 추정(첫 코드가 단화음이면 단조). ③이면 keyGuessed=true —
 * 호출자는 장치를 확정 사실이 아니라 "추정"으로 다뤄야 한다(대표곡 주입 금지).
 * 단조로 표기됐는데 tonic 화음이 장3화음이면 블루스/믹솔리디안 조성으로 본다
 * (La Grange: "A minor" + A–C–D → 장조 기준 I–bIII–IV = 부기 리프).
 */
export function analyzeProgression(
  chordsRaw: string,
  keyText: string | null | undefined
): (RomanAnalysis & { keyGuessed: boolean; keySource: KeySource }) | null {
  const tokens = splitChords(chordsRaw)
  const chords = tokens.map(parseChord).filter((c): c is ParsedChord => c !== null)
  if (chords.length < 2) return null
  const hasRoot = (tonic: number) => chords.some((c) => c.root === tonic)
  let key = parseKey(keyText)
  let keySource: KeySource = 'source'
  if (key && !hasRoot(key.tonic)) {
    // 출처 키가 코드와 안 맞음(카포/이조 차트 vs 원곡 키 표기가 섞인 경우). 상대조부터.
    const rel: ParsedKey | null =
      key.mode === 'major'
        ? { tonic: (key.tonic + 9) % 12, mode: 'minor' }
        : key.mode === 'minor'
          ? { tonic: (key.tonic + 3) % 12, mode: 'major' }
          : null
    if (rel && hasRoot(rel.tonic)) {
      key = rel
      keySource = 'relative'
    } else {
      key = null
    }
  }
  if (!key) {
    key = { tonic: chords[0].root, mode: chords[0].quality === 'min' ? 'minor' : 'major' }
    keySource = 'guessed'
  }
  if (key.mode === 'minor') {
    const tonicChord = chords.find((c) => c.root === key!.tonic)
    if (tonicChord && tonicChord.quality === 'maj') key = { ...key, mode: 'mixolydian' }
  }
  const numerals = chords.map((c) => numeralFor(c, key!))
  const devices = [...new Set(DEVICE_RULES.filter((r) => r.test(numerals, key!)).map((r) => r.name))]
  return { key, chords, numerals, roman: numerals.join('–'), devices, keyGuessed: keySource === 'guessed', keySource }
}

/**
 * 장치 → 널리 알려진 대표곡 (참고 목록). 왜 있나: 2026-08-15 벤치에서 Sonnet은
 * 장치를 정확히 명명하면서도(파헬벨, 안달루시아 종지) 그 장치를 쓰는 유명곡을
 * 회수하지 못했다(코드→곡 역방향 약점).
 *
 * ⚠ 2026-08-16 교차검증: 이 목록이 dossier를 통해 프롬프트에 들어간 채로 벤치 정답과
 * 겹쳐 "held-out" 수치를 오염시켰고, 출처 오류(Santana "Smooth"는 안달루시아 목록에
 * 없음)도 있었다. 지금은 **기본 비활성**(SEED_DOSSIER_EXEMPLARS=1일 때만 주입,
 * lib/dossier.ts) — 켜더라도 키 추정(keyGuessed) 상태에선 주입하지 않고 판정 콜에는
 * 절대 보이지 않는다. 항목은 source의 목록에서 확인된 것만 남긴다.
 */
export const DEVICE_EXEMPLARS: Record<string, { songs: string[]; source: string }> = {
  [DEVICE.CREEP_LOOP]: {
    songs: ['Radiohead — Creep', 'The Hollies — The Air That I Breathe', 'Lana Del Rey — Get Free'],
    source: 'Creep 크레딧(Hammond/Hazlewood 추가); Get Free는 분쟁 종결(크레딧 미갱신)이라 유사성 주장만',
  },
  [DEVICE.IV_iv]: {
    songs: ['The Beatles — In My Life', 'David Bowie — Space Oddity', 'Radiohead — Creep', 'The Hollies — The Air That I Breathe'],
    source: '차용 iv(borrowed iv) 대표 사례 (https://en.wikipedia.org/wiki/Borrowed_chord)',
  },
  [DEVICE.PACHELBEL]: {
    songs: ['Pet Shop Boys — Go West', 'Ralph McTell — Streets of London', 'Green Day — Basket Case', 'Maroon 5 — Memories', 'Coolio — C U When U Get There'],
    source: 'https://en.wikipedia.org/wiki/Pachelbel%27s_Canon (popular songs 절)',
  },
  [DEVICE.ANDALUSIAN]: {
    songs: ['Ray Charles — Hit the Road Jack', 'Del Shannon — Runaway', 'Dire Straits — Sultans of Swing', 'The Turtles — Happy Together', 'Stray Cats — Stray Cat Strut', 'Michael Jackson — Smooth Criminal', "The Ventures — Walk Don't Run"],
    source: 'https://en.wikipedia.org/wiki/List_of_popular_music_songs_featuring_Andalusian_cadences (2026-08-16 대조: Santana "Smooth"는 없음)',
  },
  [DEVICE.FOUR_CHORD]: {
    songs: ["Journey — Don't Stop Believin'", 'U2 — With or Without You', 'Bob Marley — No Woman, No Cry', 'The Beatles — Let It Be', 'Green Day — When I Come Around', 'Lady Gaga — Poker Face', 'The Cranberries — Zombie', 'Linkin Park — Numb'],
    source: 'https://en.wikipedia.org/wiki/I%E2%80%93V%E2%80%93vi%E2%80%93IV_progression',
  },
  [DEVICE.FIFTIES]: {
    songs: ['Ben E. King — Stand by Me', 'The Penguins — Earth Angel', 'The Police — Every Breath You Take', 'Justin Bieber — Baby', 'Sean Kingston — Beautiful Girls'],
    source: 'https://en.wikipedia.org/wiki/%2750s_progression',
  },
  [DEVICE.THREE_CHORD]: {
    songs: ['Chuck Berry — Johnny B. Goode', 'Elvis Presley — Hound Dog', "The Beatles — Can't Buy Me Love", 'Led Zeppelin — Rock and Roll'],
    source: '12마디 블루스 대표곡 (일반 지식)',
  },
  [DEVICE.BOOGIE]: {
    songs: ["John Lee Hooker — Boogie Chillen'", 'ZZ Top — La Grange', 'Canned Heat — On the Road Again', 'George Thorogood — Bad to the Bone', 'The Doors — Roadhouse Blues', 'Foghat — Slow Ride'],
    source: '부기 계보 (일반 지식; La Cienega v. ZZ Top 1995는 공중영역 판결이라 유사성 판단 없음)',
  },
  [DEVICE.DORIAN_VAMP]: {
    songs: ['Miles Davis — So What', 'Santana — Oye Como Va', 'Daft Punk — Get Lucky', 'The Doors — Riders on the Storm', 'Pink Floyd — Breathe'],
    source: '도리안 모드 대표곡 (일반 지식)',
  },
}

/** 감지된 장치들의 대표곡(시드 자신은 제외, 중복 제거, 최대 8) */
export function exemplarsFor(devices: string[], seedArtist?: string, seedTrack?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const selfKey = seedArtist && seedTrack ? `${seedArtist} — ${seedTrack}`.toLowerCase() : null
  for (const d of devices) {
    for (const s of DEVICE_EXEMPLARS[d]?.songs ?? []) {
      const k = s.toLowerCase()
      if (seen.has(k)) continue
      if (selfKey && (k === selfKey || (seedTrack && k.includes(seedTrack.toLowerCase()) && seedArtist && k.includes(seedArtist.toLowerCase())))) continue
      seen.add(k)
      out.push(s)
      if (out.length >= 8) return out
    }
  }
  return out
}

export function keyToString(k: ParsedKey): string {
  const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
  return `${names[k.tonic]} ${k.mode}`
}
