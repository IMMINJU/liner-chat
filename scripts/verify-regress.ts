/**
 * Spotify 검증기 회귀 측정 — 비용 0 (Spotify 검색만, LLM 호출 없음, DB 쓰기 없음).
 *
 *   pnpm tsx scripts/verify-regress.ts [--only=cls1,cls2] [--json=out.json] [--concurrency=3]
 *
 * scripts/fixtures/verify-cases.ts 의 각 튜플을 verifyTrack(dryRun)으로 돌려
 *   - expect 'pass' 인데 떨어지면  MISS   (검증기가 놓치는 실제 곡 — 줄여야 할 수치)
 *   - expect 'fail' 인데 통과하면  FALSE ACCEPT (오수락 — 0이어야 한다, exit 1)
 *   - expect 'either' 는 관찰만
 * 을 세고, 클래스별로 집계한다. 규칙을 고칠 때마다 전/후를 비교하는 용도.
 *
 * Requires: SPOTIFY_CLIENT_ID/SECRET (.env.local 자체 로딩)
 */
import fs from 'node:fs'
for (const f of ['.env.local', '.env']) {
  if (fs.existsSync(f)) {
    try {
      process.loadEnvFile(f)
    } catch {
      /* ignore */
    }
  }
}

type Row = {
  artist: string
  track: string
  album: string
  year: number
  expect: string
  cls: string
  note?: string
  ok: boolean
  reason?: string
  relaxed?: string[]
  canonicalized?: string
  matched?: { artist: string; album: string; year: number | null; track: string }
  nearest?: { artist?: string; track?: string; album: string; year: number | null }
  ms: number
}

async function main() {
  const args = new Map<string, string>()
  for (const a of process.argv.slice(2)) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a)
    if (m) args.set(m[1], m[2] ?? '1')
  }
  const only = args.get('only')?.split(',').filter(Boolean)
  const concurrency = Number(args.get('concurrency') ?? 3)
  const jsonOut = args.get('json')

  const { VERIFY_CASES } = await import('./fixtures/verify-cases')
  const { verifyTrack } = await import('../lib/spotify/catalog')

  const cases = only ? VERIFY_CASES.filter((c) => only.includes(c.cls)) : VERIFY_CASES
  const rows: Row[] = new Array(cases.length)
  let next = 0
  const worker = async () => {
    while (next < cases.length) {
      const i = next++
      const c = cases[i]
      const t0 = Date.now()
      try {
        const r = await verifyTrack(
          { artist: c.artist, track: c.track, album: c.album, year: c.year },
          { dryRun: true }
        )
        rows[i] = r.ok
          ? {
              ...c,
              ok: true,
              relaxed: r.relaxed,
              canonicalized: r.canonicalized,
              matched: { artist: r.track.artistName, album: r.track.album, year: r.track.year, track: r.track.name },
              ms: Date.now() - t0,
            }
          : { ...c, ok: false, reason: r.reason, nearest: r.nearest, ms: Date.now() - t0 }
      } catch (err) {
        rows[i] = { ...c, ok: false, reason: `INFRA ${(err as Error).message}`, ms: Date.now() - t0 }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))

  const tag = (r: Row) => {
    if (r.expect === 'pass') return r.ok ? 'ok   ' : 'MISS '
    if (r.expect === 'fail') return r.ok ? 'FALSE' : 'ok   '
    return r.ok ? '(pass)' : '(fail)'
  }
  const fmt = (r: Row) => {
    const head = `${tag(r)} [${r.cls}] ${r.artist} — ${r.track} | ${r.album} ${r.year}`
    if (r.ok) {
      const m = r.matched!
      return `${head}\n        → ${m.artist} — "${m.track}" | ${m.album} ${m.year ?? '?'}${
        r.relaxed?.length ? `  relaxed=[${r.relaxed.join(',')}]` : ''
      }${r.canonicalized ? ` canonicalized=${r.canonicalized}` : ''}`
    }
    const n = r.nearest
    return `${head}\n        ✗ ${r.reason}${
      n ? ` (nearest: ${n.artist ?? ''} — ${n.track ?? ''} | ${n.album} ${n.year ?? ''})` : ''
    }`
  }

  const byCls = new Map<string, { pass: number; miss: number; falseAccept: number; safeFail: number; either: number }>()
  let miss = 0,
    falseAccept = 0,
    expPass = 0,
    expFail = 0
  for (const r of rows) {
    const b = byCls.get(r.cls) ?? { pass: 0, miss: 0, falseAccept: 0, safeFail: 0, either: 0 }
    if (r.expect === 'pass') {
      expPass++
      if (r.ok) b.pass++
      else {
        b.miss++
        miss++
      }
    } else if (r.expect === 'fail') {
      expFail++
      if (r.ok) {
        b.falseAccept++
        falseAccept++
      } else b.safeFail++
    } else b.either++
    byCls.set(r.cls, b)
  }

  console.log(rows.map(fmt).join('\n'))
  console.log('\n=== 요약 ===')
  console.log(`expected pass: ${expPass - miss}/${expPass} 통과 (MISS ${miss})`)
  console.log(`expected fail: ${expFail - falseAccept}/${expFail} 안전 (FALSE ACCEPT ${falseAccept})`)
  console.log(
    `either: ${rows.filter((r) => r.expect === 'either').length} (통과 ${rows.filter((r) => r.expect === 'either' && r.ok).length})`
  )
  console.log('\n클래스별:')
  for (const [cls, b] of byCls) {
    console.log(
      `  ${cls.padEnd(16)} pass ${b.pass}  miss ${b.miss}  falseAccept ${b.falseAccept}  safeFail ${b.safeFail}  either ${b.either}`
    )
  }
  const relaxedCounts = new Map<string, number>()
  for (const r of rows) for (const k of r.relaxed ?? []) relaxedCounts.set(k, (relaxedCounts.get(k) ?? 0) + 1)
  if (relaxedCounts.size) {
    console.log('\nrelaxed 게이트 발화:')
    for (const [k, n] of relaxedCounts) console.log(`  ${k}: ${n}`)
  }
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 1))
    console.log(`\n→ ${jsonOut}`)
  }
  if (falseAccept > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
