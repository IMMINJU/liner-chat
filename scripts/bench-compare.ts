/**
 * scripts/bench-compare.ts — bench-archetype.ts 결과 JSON 두 개 이상을 arm으로 놓고 비교한다
 * (파일만 읽음, API·DB 비용 0).
 *
 * 케이스별로 반복 회차의 중앙값을 내고, arm 간 케이스 단위 부호검정(sign test: 개선/악화/동률 케이스 수와
 * 양측 p값)을 찍는다. 8케이스면 8/8 일치여도 p=0.008이라 "방향"만 읽는 도구다 — 효과 크기 단정 금지.
 *
 * Run: pnpm tsx scripts/bench-compare.ts <base.json> <other.json> [<other2.json> ...]
 */
import fs from 'node:fs'

type Run = {
  id: string
  ok: boolean
  ms: number
  hitsHeldOut?: string[]
  hitsLeaked?: string[]
  hitsKinshipHeldOut?: string[]
  typedOk?: number
  typedTotal?: number
  intruders?: string[]
  estUsd?: number
  dossier?: { device: string | null } | null
  judge?: { status: string } | null
}
type Bench = { tag: string; provenance?: { flags?: Record<string, boolean>; concurrency?: number; repeat?: number; git?: { sha: string; dirty: boolean }; promptSha1?: string }; results: Run[] }

function median(xs: number[]): number {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

/** 양측 이항검정 p값 (p=0.5), 동률 제외 */
function signTestP(wins: number, losses: number): number {
  const n = wins + losses
  if (n === 0) return 1
  const k = Math.min(wins, losses)
  const C = (n: number, k: number) => {
    let r = 1
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i
    return r
  }
  let p = 0
  for (let i = 0; i <= k; i++) p += C(n, i)
  p = (p / 2 ** n) * 2
  return Math.min(1, p)
}

type CaseStat = { heldOut: number; leaked: number; kin: number; intr: number; typedRate: number | null; devAgree: number | null; usd: number | null; ms: number; failed: number; runs: number }

function perCase(b: Bench): Map<string, CaseStat> {
  const out = new Map<string, CaseStat>()
  const ids = [...new Set(b.results.map((r) => r.id))]
  for (const id of ids) {
    const rs = b.results.filter((r) => r.id === id)
    const ok = rs.filter((r) => r.ok)
    const devices = ok.map((r) => r.dossier?.device ?? '(none)')
    const modal = devices.length ? Math.max(...[...new Set(devices)].map((d) => devices.filter((x) => x === d).length)) / devices.length : null
    const typedOk = ok.reduce((s, r) => s + (r.typedOk ?? 0), 0)
    const typedTot = ok.reduce((s, r) => s + (r.typedTotal ?? 0), 0)
    const usd = ok.map((r) => r.estUsd).filter((x): x is number => typeof x === 'number')
    out.set(id, {
      heldOut: median(rs.map((r) => r.hitsHeldOut?.length ?? 0)),
      leaked: median(rs.map((r) => r.hitsLeaked?.length ?? 0)),
      kin: median(rs.map((r) => r.hitsKinshipHeldOut?.length ?? 0)),
      intr: median(rs.map((r) => r.intruders?.length ?? 0)),
      typedRate: typedTot ? typedOk / typedTot : null,
      devAgree: modal,
      usd: usd.length ? mean(usd) : null,
      ms: median(ok.map((r) => r.ms)),
      failed: rs.length - ok.length,
      runs: rs.length,
    })
  }
  return out
}

function main() {
  const files = process.argv.slice(2)
  if (files.length < 2) {
    console.log('사용: pnpm tsx scripts/bench-compare.ts <base.json> <other.json> [...]')
    process.exit(1)
  }
  const benches = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as Bench)
  const base = benches[0]
  for (const b of benches) {
    const p = b.provenance
    console.log(`arm ${b.tag}: runs ${b.results.length} · repeat ${p?.repeat ?? '?'} · concurrency ${p?.concurrency ?? '?'} · git ${p?.git?.sha ?? '?'}${p?.git?.dirty ? '+dirty' : ''} · prompt ${p?.promptSha1 ?? '?'} · flags ${JSON.stringify(p?.flags ?? {})}`)
  }
  const stats = benches.map(perCase)
  const ids = [...stats[0].keys()]
  const metrics: { key: keyof CaseStat; label: string; higherBetter: boolean }[] = [
    { key: 'heldOut', label: 'held-out(중앙값)', higherBetter: true },
    { key: 'kin', label: 'kinship held-out', higherBetter: true },
    { key: 'intr', label: 'intrusion', higherBetter: false },
    { key: 'leaked', label: 'leaked', higherBetter: true },
    { key: 'typedRate', label: 'typed 비율', higherBetter: true },
    { key: 'devAgree', label: 'dossier 장치 일치율', higherBetter: true },
    { key: 'usd', label: '추정 $/건', higherBetter: false },
    { key: 'ms', label: 'ms(중앙값)', higherBetter: false },
  ]
  console.log('\n케이스별 (arm 순서대로 값):')
  for (const id of ids) {
    const cells = stats.map((st) => {
      const s = st.get(id)
      if (!s) return '-'
      return `ho ${s.heldOut}/lk ${s.leaked}/kin ${s.kin}/int ${s.intr}/typed ${s.typedRate === null ? '-' : Math.round(s.typedRate * 100) + '%'}/dev ${s.devAgree === null ? '-' : Math.round(s.devAgree * 100) + '%'}/$${s.usd === null ? '-' : s.usd.toFixed(3)}/${Math.round(s.ms / 1000)}s${s.failed ? `/fail ${s.failed}` : ''}`
    })
    console.log(`  ${id}: ${cells.join('  |  ')}`)
  }
  console.log('\narm 요약 (케이스 중앙값의 평균 / 실패 수 / 평균 $ / 평균 ms):')
  for (let i = 0; i < benches.length; i++) {
    const st = stats[i]
    const vals = [...st.values()]
    console.log(
      `  ${benches[i].tag}: held-out ${mean(vals.map((v) => v.heldOut)).toFixed(2)} · kinship ${mean(vals.map((v) => v.kin)).toFixed(2)} · intrusion ${mean(vals.map((v) => v.intr)).toFixed(2)} · leaked ${mean(vals.map((v) => v.leaked)).toFixed(2)} · typed ${(() => { const t = vals.map((v) => v.typedRate).filter((x): x is number => x !== null); return t.length ? Math.round(mean(t) * 100) + '%' : '-' })()} · dev 일치 ${(() => { const t = vals.map((v) => v.devAgree).filter((x): x is number => x !== null); return t.length ? Math.round(mean(t) * 100) + '%' : '-' })()} · 실패 ${vals.reduce((s, v) => s + v.failed, 0)} · $${(() => { const t = vals.map((v) => v.usd).filter((x): x is number => x !== null); return t.length ? mean(t).toFixed(3) : '-' })()}/건 · ${Math.round(mean(vals.map((v) => v.ms)) / 1000)}s`
    )
  }
  for (let j = 1; j < benches.length; j++) {
    console.log(`\n${benches[j].tag} vs ${base.tag} (케이스 단위 부호검정, 동률 제외):`)
    for (const m of metrics) {
      let wins = 0, losses = 0, ties = 0
      for (const id of ids) {
        const a = stats[0].get(id)?.[m.key]
        const b = stats[j].get(id)?.[m.key]
        if (a === null || a === undefined || b === null || b === undefined) continue
        const av = a as number, bv = b as number
        if (av === bv) ties++
        else if ((bv > av) === m.higherBetter) wins++
        else losses++
      }
      const p = signTestP(wins, losses)
      console.log(`  ${m.label}: 개선 ${wins} · 악화 ${losses} · 동률 ${ties} · p=${p.toFixed(3)}${wins + losses < 6 ? ' (동률 많음 — 판정 보류)' : p < 0.05 ? ' *' : ''}`)
    }
  }
}

main()
