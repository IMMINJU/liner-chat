/**
 * scripts/check-harmony.ts — lib/harmony.ts 결정 코드 회귀 검사 (API 비용 0, DB 불필요).
 *
 * 2026-08-16 교차검증에서 확인된 오탐 사례를 고정한다. 하나라도 어긋나면 exit 1.
 * Run: pnpm tsx scripts/check-harmony.ts
 */
import { analyzeProgression, parseChord, parseKey, splitChords, DEVICE, DEVICE_EXEMPLARS } from '@/lib/harmony'

let failed = 0
function eq(label: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  if (g === w) console.log(`  ok   ${label}`)
  else {
    failed++
    console.log(`  FAIL ${label}\n       got  ${g}\n       want ${w}`)
  }
}
const an = (chords: string, key: string | null) => {
  const r = analyzeProgression(chords, key)
  return r ? { roman: r.roman, devices: r.devices, keySource: r.keySource, guessed: r.keyGuessed } : null
}

console.log('parseKey (앵커):')
eq('"Key: G major" → G major', parseKey('Key: G major'), { tonic: 7, mode: 'major' })
eq('"key of C" → C major', parseKey('key of C'), { tonic: 0, mode: 'major' })
eq('"C major / A minor" → C major', parseKey('C major / A minor'), { tonic: 0, mode: 'major' })
eq('"F# minor"', parseKey('F# minor'), { tonic: 6, mode: 'minor' })
eq('"Bbm" → Bb minor', parseKey('Bbm'), { tonic: 10, mode: 'minor' })
eq('"D Dorian"', parseKey('D Dorian'), { tonic: 2, mode: 'dorian' })
eq('"the key is F" → null (산문)', parseKey('the key is F'), null)
eq('"capo 2, key G" → null (산문)', parseKey('capo 2, key G'), null)
eq('"g minor" → null (소문자 tonic 거부)', parseKey('g minor'), null)

console.log('parseChord:')
eq('CM7 → maj', parseChord('CM7')?.quality, 'maj')
eq('Cmaj7 → maj', parseChord('Cmaj7')?.quality, 'maj')
eq('Cm7 → min', parseChord('Cm7')?.quality, 'min')
eq('Cm7sus4 → min', parseChord('Cm7sus4')?.quality, 'min')
eq('C7sus4 → sus', parseChord('C7sus4')?.quality, 'sus')
eq('C-7 → min', parseChord('C-7')?.quality, 'min')
eq('D/F# bass', parseChord('D/F#')?.bass, 6)

console.log('splitChords:')
eq('ASCII 하이픈 "F-Am-Bb-Bbm"', splitChords('F-Am-Bb-Bbm'), ['F', 'Am', 'Bb', 'Bbm'])
eq('en dash', splitChords('F–Am–Bb–Bbm'), ['F', 'Am', 'Bb', 'Bbm'])
eq('"C-7 F-7" 단조 하이픈 보존', splitChords('C-7 F-7'), ['C-7', 'F-7'])
eq('화살표/쉼표', splitChords('Am → G, F | E7'), ['Am', 'G', 'F', 'E7'])

console.log('analyzeProgression:')
eq('입춘 F–Am–Bb–Bbm | F major', an('F–Am–Bb–Bbm', 'F major'), {
  roman: 'I–iii–IV–iv', devices: [DEVICE.IV_iv], keySource: 'source', guessed: false,
})
eq('Creep G–B–C–Cm | G major', an('G–B–C–Cm', 'G major'), {
  roman: 'I–III–IV–iv', devices: [DEVICE.CREEP_LOOP, DEVICE.IV_iv], keySource: 'source', guessed: false,
})
eq('Basket Case (단조 표기 보존) | Eb major → 파헬벨', an('Eb–Bb–Cm–Gm–Ab–Eb–Ab–Bb', 'Eb major')?.devices, [DEVICE.PACHELBEL])
eq('La Grange A–C–D | "A minor" → 믹솔리디안 재해석, 부기', an('A–C–D', 'A minor'), {
  roman: 'I–bIII–IV', devices: [DEVICE.BOOGIE], keySource: 'source', guessed: false,
})
eq('Hit the Road Jack Am–G–F–E7 | "Ab minor" → 추정 A minor, 안달루시아(추정 표시)', an('Am–G–F–E7', 'Ab minor'), {
  roman: 'i–VII–VI–V', devices: [DEVICE.ANDALUSIAN], keySource: 'guessed', guessed: true,
})
eq('"Key: G major" 접두사가 있어도 G로', an('Em–C–G–D', 'Key: G major')?.roman, 'vi–IV–I–V')
eq('Em–C–G–D | G major → 4코드 순환', an('Em–C–G–D', 'G major')?.devices, [DEVICE.FOUR_CHORD])
eq('Am–F–C–G | A minor → 같은 4코드 순환(상대조 회전)', an('Am–F–C–G', 'A minor')?.devices, [DEVICE.FOUR_CHORD])
eq('Dm–G–Em–Am | C major → 상대조 A minor, 도리안 오탐 없음', an('Dm–G–Em–Am', 'C major'), {
  roman: 'iv–VII–v–i', devices: [], keySource: 'relative', guessed: false,
})
eq('Dm–F–G | D dorian → 도리안 vamp', an('Dm–F–G', 'D dorian')?.devices, [DEVICE.DORIAN_VAMP])
eq('Em–A | E minor → 도리안 vamp', an('Em–A', 'E minor')?.devices, [DEVICE.DORIAN_VAMP])
eq('Am–D–G–C | A minor → i·IV 있으나 4화음이라 vamp 아님', an('Am–D–G–C', 'A minor')?.devices.includes(DEVICE.DORIAN_VAMP), false)
eq('키 없음 → 첫 코드 추정', an('C–G–Am–F', null)?.keySource, 'guessed')
eq('코드 1개 → null', an('C', 'C major'), null)

console.log('DEVICE_EXEMPLARS:')
for (const [k, v] of Object.entries(DEVICE_EXEMPLARS)) {
  eq(`키가 DEVICE 상수: ${k.slice(0, 24)}…`, Object.values(DEVICE).includes(k as (typeof DEVICE)[keyof typeof DEVICE]), true)
  eq(`곡 표기 "Artist — Track": ${k.slice(0, 24)}…`, v.songs.every((s) => s.includes(' — ')), true)
}
eq('Santana "Smooth"는 안달루시아 목록에 없다', DEVICE_EXEMPLARS[DEVICE.ANDALUSIAN].songs.some((s) => /Santana — Smooth$/.test(s)), false)
eq('장치 이름에 곡명/아티스트명 없음', Object.values(DEVICE).some((n) => /Creep|In My Life|Space Oddity|후커|Hooker/.test(n)), false)

if (failed) {
  console.log(`\n${failed} FAILED`)
  process.exit(1)
}
console.log('\nall ok')
