/**
 * scripts/bench-replay.ts — 과거 벤치 큐레이션을 **현재 하니스 규칙**으로 소급 재집계
 * (API 비용 0, DB read-only).
 *
 * 왜: 2026-08-16 교차검증에서 옛 하니스의 hit이 (a) 부분일치·아티스트-only 매칭
 * (b) 프롬프트에 주입된 정답(DEVICE_EXEMPLARS·평론 비교곡·장치 라벨)을 held-out으로
 * 세는 문제로 부풀려졌다. 저장된 curation_tracks + pipeline_stats.dossier로 exact 매칭과
 * 누출 분리를 다시 계산하면 "그때 실제로 무보조로 나온 건 무엇이었나"를 볼 수 있다.
 * 단, 옛 행에는 factTexts가 없어(개수만 저장) 외부 사실 본문 누출은 못 잡는다 —
 * `leakUnknown`으로 표시한다. 시스템 프롬프트 누출은 **현재** 프롬프트로 판정한다
 * (그때 프롬프트는 저장돼 있지 않다 — 카논 예시 절은 그때도 있었으므로 근사).
 *
 * Run: pnpm tsx scripts/bench-replay.ts [--tag=final] [--ids=107,108] [--all]
 */
import { and, asc, eq, inArray, like } from 'drizzle-orm'
import { db } from '@/db/client'
import { artists, curationTracks, curations, tracks } from '@/db/schema'
import { getSystemPromptText, type Category } from '@/lib/kinship'
import { CASES, leakHaystack, scoreRows, type Row } from './bench-lib'

for (const f of ['.env.local', '.env']) {
  try {
    process.loadEnvFile(f)
  } catch {
    // 파일 없어도 됨
  }
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL 누락')
  process.exit(1)
}

async function main() {
  const args = process.argv.slice(2)
  const tag = args.find((a) => a.startsWith('--tag='))?.slice(6)
  const ids = args.find((a) => a.startsWith('--ids='))?.slice(6)?.split(',').map(Number).filter((n) => Number.isFinite(n))
  const all = args.includes('--all')
  if (!tag && !ids && !all) {
    console.log('사용: --tag=<bench tag> | --ids=1,2,3 | --all  (벤치 마커 [bench:archetype:*]가 붙은 큐레이션만)')
    return
  }
  const marker = tag ? `[calibration] [bench:archetype:${tag}]%` : '[calibration] [bench:archetype:%'
  const rowsCur = await db
    .select({ id: curations.id, query: curations.query, stats: curations.pipelineStats, seedTrackId: curations.seedTrackId })
    .from(curations)
    .where(ids ? inArray(curations.id, ids) : like(curations.query, marker))
    .orderBy(asc(curations.id))
  const systemPrompt = getSystemPromptText()
  const summary: Record<string, { runs: number; heldOut: number[]; leaked: number[]; kin: number[]; intr: number[]; unknown: number }> = {}
  for (const c of rowsCur) {
    const q = c.query ?? ''
    const cs = CASES.find((k) => q.endsWith(k.seed.track_query))
    if (!cs) {
      console.log(`#${c.id} 케이스 미식별: ${q}`)
      continue
    }
    const trs = await db
      .select({ category: curationTracks.category, name: tracks.name, artist: artists.name })
      .from(curationTracks)
      .innerJoin(tracks, eq(tracks.id, curationTracks.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .where(and(eq(curationTracks.curationId, c.id)))
      .orderBy(asc(curationTracks.position))
    const rows: Row[] = trs.map((t) => ({ artist: t.artist, track: t.name, category: t.category as Category }))
    const d = c.stats?.dossier
    const leakUnknown = !!d && d.status === 'ok' && !Array.isArray(d.factTexts)
    const sc = scoreRows(cs, rows, leakHaystack(systemPrompt, d))
    const s = (summary[cs.id] ??= { runs: 0, heldOut: [], leaked: [], kin: [], intr: [], unknown: 0 })
    s.runs++
    s.heldOut.push(sc.hitsHeldOut.length)
    s.leaked.push(sc.hitsLeaked.length)
    s.kin.push(sc.hitsKinshipHeldOut.length)
    s.intr.push(sc.intruders.length)
    if (leakUnknown) s.unknown++
    const tagOf = q.match(/\[bench:archetype:([^\]]+)\]/)?.[1] ?? '-'
    console.log(
      `#${c.id} ${cs.id} [${tagOf}] held-out ${sc.hitsHeldOut.length}${sc.hitsLeaked.length ? ` (+leaked ${sc.hitsLeaked.length})` : ''}${sc.hitsLoose.length ? ` (+loose ${sc.hitsLoose.length})` : ''} · kinship held-out ${sc.hitsKinshipHeldOut.length} · typed ${sc.typedOk}/${sc.hitsAll.length} · intrusion ${sc.intruders.length}${leakUnknown ? ' · (fact 본문 미저장 — 누출 하한)' : ''}\n    held-out: ${sc.hitsHeldOut.map((t) => t.name).join('; ') || '-'}${sc.hitsLeaked.length ? `\n    leaked: ${sc.hitsLeaked.map((t) => t.name).join('; ')}` : ''}${sc.intruders.length ? `\n    intruders: ${sc.intruders.join('; ')}` : ''}`
    )
  }
  console.log('\n케이스별 (held-out 회차별 / leaked / kinship held-out / intrusion):')
  for (const [id, s] of Object.entries(summary)) {
    console.log(`  ${id}: runs ${s.runs} · held-out ${s.heldOut.join('/')} · leaked ${s.leaked.join('/')} · kinship ${s.kin.join('/')} · intrusion ${s.intr.join('/')}${s.unknown ? ` · fact 미저장 ${s.unknown}` : ''}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
