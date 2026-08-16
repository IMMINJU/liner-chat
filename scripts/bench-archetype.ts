/**
 * scripts/bench-archetype.ts — 원형(archetype) 일반화 벤치 (2026-08-16 하니스 재작성).
 *
 * 질문: 프롬프트에 "이 시드엔 이 곡"이 없어도, 시드와 **이름 붙일 수 있는 원형**
 * (화성 장치·그루브 원형·창법)을 공유하는 곡이 나오는가? 그리고 어떤 시드에도
 * 붙는 만능 정조 픽(Glory Box류)이 kinship 자리를 차지하지 않는가?
 *
 * 2026-08-16 교차검증에서 드러난 결함을 고친 것:
 *   - **누출을 실행 시점 입력에서 자동 산출**한다. 정답이 그 실행의 시스템 프롬프트,
 *     dossier(장치 대표곡·평론 비교곡·외부 사실 본문·장치 라벨), userNote 어디에든
 *     이름으로 있었으면 `leaked`, 아니면 `heldOut`. 헤드라인은 heldOut만 센다.
 *     (예전 하니스는 4항 카논 쌍만 손으로 차감해 DEVICE_EXEMPLARS 주입을 놓쳤고,
 *     final 22 hit 중 16이 프롬프트에 있던 곡이었다.)
 *   - 매칭은 exact(정규화 후 아티스트 일치 + 꼬리 부제 제거 후 트랙 일치). 양방향
 *     부분일치("Smooth"↔"Smooth Criminal") 없음. 아티스트만 적힌 정답은 `loose`로
 *     분리 집계(헤드라인 제외).
 *   - 분모는 실패 포함(n = 케이스 × 반복). 실패는 hit 0·intrusion 0으로 산입하고
 *     실패 수를 따로 보고한다.
 *   - `--repeat=N`으로 케이스당 반복. 케이스별 중앙값/범위와 dossier 장치 일치율을 낸다.
 *   - 프로비넌스(git SHA·dirty·모델·플래그·프롬프트 해시·concurrency)를 JSON에 남긴다.
 *   - "kinship 정답" 대신 typed category: 정답마다 연도로 허용 카테고리를 정하고
 *     (|Δ|≤8 → peer|kinship, 더 이르면 influence|kinship, 더 늦으면 descendant|kinship)
 *     노출 카테고리가 허용 집합에 드는 비율을 본다.
 *   - intrusion은 곡이 아니라 **아티스트** 단위(같은 실패 양식을 다른 곡으로 우회 못 하게).
 *
 * ⚠ 실행마다 실제 비용 발생: 케이스당 dossier(웹 검색 ≤3) + Sonnet 1~2콜 +
 *   판정 콜 + Spotify/Last.fm + DB 행 생성. --yes 없이는 계획만 출력.
 *
 * Run:  pnpm tsx scripts/bench-archetype.ts --yes [--tag=name] [--only=id,id] [--repeat=1]
 *       [--concurrency=2] [--out=path.json]
 * 저장되는 query에는 "[calibration] [bench:archetype:<tag>]" 마커가 붙어 리포트의
 * 캘리브레이션 필터(--exclude-bench / --tag)로 분리된다.
 */

import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { curations } from '@/db/schema'
import { runCuration } from '@/lib/curator'
import { getSystemPromptText, isCanonExamplesStripped } from '@/lib/kinship'
import { MODELS } from '@/lib/anthropic'
import { isSeedDossierEnabled, isExemplarsEnabled } from '@/lib/dossier'
import { CASES, collectRows, leakHaystack, scoreRows, type Case } from './bench-lib'

for (const f of ['.env.local', '.env']) {
  try {
    process.loadEnvFile(f)
  } catch {
    // 파일 없어도 됨
  }
}
const REQUIRED_ENV = ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'LASTFM_API_KEY']
const missing = REQUIRED_ENV.filter((k) => !process.env[k])
if (missing.length > 0) {
  console.error(`환경변수 누락: ${missing.join(', ')} — .env.local 확인.`)
  process.exit(1)
}

// ---- provenance ---------------------------------------------------------------

function gitInfo(): { sha: string; dirty: boolean } {
  try {
    const sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
    const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim().length > 0
    return { sha, dirty }
  } catch {
    return { sha: 'unknown', dirty: true }
  }
}

function median(xs: number[]): number {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// ---- main ---------------------------------------------------------------------

type RunResult = {
  id: string
  rep: number
  ok: boolean
  code?: string
  curationId?: number
  ms: number
  shown?: string[]
  kinship?: string[]
  hitsHeldOut?: string[]
  hitsLeaked?: string[]
  hitsLoose?: string[]
  hitsKinshipHeldOut?: string[]
  typedOk?: number
  typedTotal?: number
  intruders?: string[]
  leakUnknown?: boolean
  seedArchetypes?: string[]
  dossier?: { status: string; chords: string | null; roman: string | null; device: string | null } | null
  judge?: { status: string; ms: number; coverage?: number } | null
  /** pipeline_stats.usage.estUsd — 공시 단가 기준 추정 비용(USD, intent 제외) */
  estUsd?: number
  kinshipProposals?: unknown[]
  lineage?: string
}

async function main() {
  const args = process.argv.slice(2)
  const yes = args.includes('--yes')
  const tag = args.find((a) => a.startsWith('--tag='))?.slice(6) ?? 'run'
  const only = args.find((a) => a.startsWith('--only='))?.slice(7)?.split(',').filter(Boolean)
  const concurrency = Number(args.find((a) => a.startsWith('--concurrency='))?.slice(14) ?? '2')
  const repeat = Math.max(1, Number(args.find((a) => a.startsWith('--repeat='))?.slice(9) ?? '1'))
  const out = args.find((a) => a.startsWith('--out='))?.slice(6)
  const cases = only ? CASES.filter((c) => only.includes(c.id)) : CASES

  const systemPrompt = getSystemPromptText()
  const provenance = {
    git: gitInfo(),
    models: MODELS,
    flags: {
      SEED_DOSSIER: isSeedDossierEnabled(),
      SEED_DOSSIER_EXEMPLARS: isExemplarsEnabled(),
      KINSHIP_CANON_EXAMPLES_STRIPPED: isCanonExamplesStripped(),
      KINSHIP_JUDGE: process.env.KINSHIP_JUDGE !== '0',
      LEAP_PHASE_B: process.env.LEAP_PHASE_B === '1',
    },
    promptSha1: createHash('sha1').update(systemPrompt).digest('hex').slice(0, 12),
    concurrency,
    repeat,
    startedAt: new Date().toISOString(),
  }
  console.log(`[bench:archetype] tag=${tag} cases=${cases.length} repeat=${repeat} concurrency=${concurrency} ${JSON.stringify(provenance.flags)} prompt=${provenance.promptSha1} git=${provenance.git.sha}${provenance.git.dirty ? '+dirty' : ''}`)
  for (const c of cases) console.log(`  - ${c.id}: ${c.seed.track_query} | 원형: ${c.archetype} | 정답 ${c.truth.length}${c.loose?.length ? ` (+loose ${c.loose.length})` : ''}`)
  if (!yes) {
    console.log('\n--yes 없이 계획만 출력했다. 실비용(케이스당 검색≤3 + Sonnet 1~2 + 판정 1 + DB 행)이 발생하니 확인 후 --yes로 재실행.')
    return
  }

  // 회차마다 독립된 dossier를 재도록 인메모리 캐시를 끈다(같은 시드의 회차별 분산 측정 + 실비용 반영).
  process.env.SEED_DOSSIER_CACHE = '0'
  const jobs: { c: Case; rep: number }[] = []
  for (let rep = 1; rep <= repeat; rep++) for (const c of cases) jobs.push({ c, rep })
  const results: RunResult[] = []
  let i = 0
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (i < jobs.length) {
        const { c, rep } = jobs[i++]
        const t0 = Date.now()
        const r = await runCuration({
          query: `[calibration] [bench:archetype:${tag}] ${c.seed.track_query}`,
          seed: c.seed,
        })
        const ms = Date.now() - t0
        if (!r.ok) {
          console.log(`[bench:archetype] ${c.id}#${rep} FAILED ${r.code} ${r.message} (${ms}ms)`)
          results.push({ id: c.id, rep, ok: false, code: r.code, ms })
          continue
        }
        const rows = collectRows(r)
        // 저장된 관측치에서 원형 명명·판정·dossier 입력을 읽는다(API 계약은 손대지 않는다).
        const saved = await db
          .select({ stats: curations.pipelineStats })
          .from(curations)
          .where(eq(curations.id, r.curationId))
        const st = saved[0]?.stats
        const seedArchetypes = st?.seedArchetypes ?? []
        const kinProps = (st?.proposals ?? []).filter((p) => p.category === 'kinship')
        const d = st?.dossier
        const dossier = d
          ? { status: d.status, chords: d.chords?.raw ?? null, roman: d.chords?.roman ?? null, device: d.chords?.device ?? null }
          : null
        // 누출 haystack: 시스템 프롬프트 + dossier가 프롬프트에 넣은 모든 문자열.
        const leakUnknown = !!d && d.status === 'ok' && !Array.isArray(d.factTexts)
        const hay = leakHaystack(systemPrompt, d)
        const { hitsAll, hitsLeaked, hitsHeldOut, hitsKinshipHeldOut, hitsLoose, typedOk, intruders } = scoreRows(c, rows, hay)
        const rec: RunResult = {
          id: c.id,
          rep,
          ok: true,
          curationId: r.curationId,
          ms,
          shown: rows.map((x) => `${x.category}:${x.artist} — ${x.track}`),
          kinship: rows.filter((x) => x.category === 'kinship').map((x) => `${x.artist} — ${x.track}`),
          hitsHeldOut: hitsHeldOut.map((t) => t.name),
          hitsLeaked: hitsLeaked.map((t) => t.name),
          hitsLoose,
          hitsKinshipHeldOut: hitsKinshipHeldOut.map((t) => t.name),
          typedOk,
          typedTotal: hitsAll.length,
          intruders,
          leakUnknown,
          seedArchetypes,
          dossier,
          judge: st?.kinshipPool?.judge ? { status: st.kinshipPool.judge.status, ms: st.kinshipPool.judge.ms, coverage: st.kinshipPool.judge.coverage } : null,
          estUsd: st?.usage?.estUsd,
          kinshipProposals: kinProps.map((p) => ({ a: p.artist, t: p.track, status: p.status, fit: p.fit, fitJudge: p.fitJudge, shared: p.sharedArchetype, judgeArch: p.archetypeJudge })),
          lineage: r.lineage_notes,
        }
        results.push(rec)
        console.log(
          `[bench:archetype] ${c.id}#${rep} #${r.curationId} ${ms}ms | held-out ${hitsHeldOut.length}/${c.truth.length}${hitsLeaked.length ? ` (+leaked ${hitsLeaked.length})` : ''}${hitsLoose.length ? ` (+loose ${hitsLoose.length})` : ''} | kinship held-out ${hitsKinshipHeldOut.length} | typed ${typedOk}/${hitsAll.length} | intrusion ${intruders.length}${intruders.length ? ` [${intruders.join('; ')}]` : ''} | judge ${rec.judge?.status ?? '-'}\n    archetypes: ${seedArchetypes.join(' / ') || '-'}${dossier?.device ? ` | dossier: ${dossier.roman} (${dossier.device})` : ''}\n    kinship: ${rec.kinship?.join(' | ')}\n    held-out: ${rec.hitsHeldOut?.join('; ') || '-'}${hitsLeaked.length ? `\n    leaked: ${rec.hitsLeaked?.join('; ')}` : ''}`
        )
      }
    })
  )

  // ---- summary (분모 = 케이스 × 반복, 실패 포함) ----
  const n = jobs.length
  const failed = results.filter((r) => !r.ok).length
  const okRes = results.filter((r) => r.ok)
  const anyHeldOut = okRes.filter((r) => (r.hitsHeldOut?.length ?? 0) > 0).length
  const anyKin = okRes.filter((r) => (r.hitsKinshipHeldOut?.length ?? 0) > 0).length
  const anyIntr = okRes.filter((r) => (r.intruders?.length ?? 0) > 0).length
  const typedOk = okRes.reduce((s, r) => s + (r.typedOk ?? 0), 0)
  const typedTotal = okRes.reduce((s, r) => s + (r.typedTotal ?? 0), 0)
  const meanMs = okRes.length ? Math.round(okRes.reduce((s, r) => s + r.ms, 0) / okRes.length) : 0
  const usdRuns = okRes.map((r) => r.estUsd).filter((x): x is number => typeof x === 'number')
  const meanUsd = usdRuns.length ? usdRuns.reduce((a, b) => a + b, 0) / usdRuns.length : null
  const totalHeldOut = okRes.reduce((s, r) => s + (r.hitsHeldOut?.length ?? 0), 0)
  const totalLeaked = okRes.reduce((s, r) => s + (r.hitsLeaked?.length ?? 0), 0)
  const perCase = cases.map((c) => {
    const rs = results.filter((r) => r.id === c.id)
    const ho = rs.map((r) => r.hitsHeldOut?.length ?? 0)
    const devices = rs.filter((r) => r.ok).map((r) => r.dossier?.device ?? '(none)')
    const modal = devices.length
      ? [...new Set(devices)].map((dv) => [dv, devices.filter((x) => x === dv).length] as const).sort((a, b) => b[1] - a[1])[0]
      : null
    return {
      id: c.id,
      runs: rs.length,
      failed: rs.filter((r) => !r.ok).length,
      heldOut: { median: median(ho), min: Math.min(...ho), max: Math.max(...ho) },
      kinshipHeldOut: rs.map((r) => r.hitsKinshipHeldOut?.length ?? 0),
      intrusion: rs.map((r) => r.intruders?.length ?? 0),
      dossierDeviceAgreement: modal ? modal[1] / devices.length : null,
      dossierDeviceModal: modal ? modal[0] : null,
    }
  })
  console.log(
    `\n[bench:archetype] SUMMARY tag=${tag} n=${n} (cases ${cases.length} × repeat ${repeat}, failed ${failed}): held-out 노출 ${anyHeldOut}/${n} (총 ${totalHeldOut}, leaked 별도 ${totalLeaked}) · kinship held-out ${anyKin}/${n} · typed ${typedOk}/${typedTotal} · intrusion ${anyIntr}/${n} · 평균 ${meanMs}ms${meanUsd !== null ? ` · 추정 ${meanUsd.toFixed(3)}/건 (합 ${(meanUsd * usdRuns.length).toFixed(2)})` : ''}`
  )
  for (const pc of perCase) {
    console.log(
      `  ${pc.id}: held-out med ${pc.heldOut.median} [${pc.heldOut.min}..${pc.heldOut.max}] · kinship ${pc.kinshipHeldOut.join('/')} · intrusion ${pc.intrusion.join('/')} · dossier device 일치 ${pc.dossierDeviceAgreement === null ? '-' : Math.round(pc.dossierDeviceAgreement * 100) + '%'}${pc.failed ? ` · failed ${pc.failed}` : ''}`
    )
  }
  if (out) {
    fs.writeFileSync(
      out,
      JSON.stringify(
        {
          tag,
          provenance: { ...provenance, finishedAt: new Date().toISOString() },
          summary: { n, failed, anyHeldOut, anyKin, anyIntr, typedOk, typedTotal, totalHeldOut, totalLeaked, meanMs, meanUsd, perCase },
          results,
        },
        null,
        1
      )
    )
    console.log(`[bench:archetype] saved → ${out}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
