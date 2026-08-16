import { and, asc, eq } from 'drizzle-orm'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { db } from '@/db/client'
import { artists, curationTracks, curations, tracks } from '@/db/schema'
import { Breadcrumb } from '@/components/Breadcrumb'
import { DiggingProvider } from '@/components/DiggingProvider'
import { PlayerProvider } from '@/components/player/PlayerProvider'
import { SeedCoverPlay } from '@/components/SeedHero'
import { TrackEntry } from '@/components/TrackEntry'
import { compressForBreadcrumb, loadAncestry } from '@/lib/ancestry'
import { formatAbsKst, stripMarkdownEmphasis } from '@/lib/format'
import { messages as m } from '@/lib/messages'
import { LOCAL_USER } from '@/lib/localUser'

export const dynamic = 'force-dynamic'

const CATEGORY_ORDER = ['influence', 'peer', 'descendant', 'kinship'] as const
type CategoryKey = (typeof CATEGORY_ORDER)[number]

type RecRow = {
  trackId: string
  trackName: string
  artist: string
  album: string | null
  release: string | null
  /** 검증기의 표시 연도(curation_tracks.display_year). 컴필/리이슈 에디션은 앨범 발매일이 곡의 연도가
   * 아니라 이걸 우선 쓴다. NULL(구 데이터)이면 release로 폴백. */
  displayYear: number | null
  coverUrl: string | null
  spotifyUrl: string | null
  category: string
  sonicLink: string
  linkDimensions: string[]
  position: number
}

export default async function CurationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id: rawId } = await params
  const id = Number(rawId)
  if (!Number.isFinite(id)) notFound()

  const head = await db
    .select()
    .from(curations)
    .where(and(eq(curations.id, id), eq(curations.userId, LOCAL_USER)))
    .limit(1)
  const curation = head[0]
  if (!curation) notFound()

  const [seedRowsP, recRowsP, ancestorsP] = await Promise.all([
    db
      .select({
        id: tracks.id,
        name: tracks.name,
        artist: artists.name,
        album: tracks.album,
        release: tracks.albumReleaseDate,
        coverUrl: tracks.albumCoverUrl,
        spotifyUrl: tracks.spotifyUrl,
      })
      .from(tracks)
      .innerJoin(artists, eq(tracks.artistId, artists.id))
      .where(eq(tracks.id, curation.seedTrackId))
      .limit(1),
    db
      .select({
        trackId: tracks.id,
        trackName: tracks.name,
        artist: artists.name,
        album: tracks.album,
        release: tracks.albumReleaseDate,
        displayYear: curationTracks.displayYear,
        coverUrl: tracks.albumCoverUrl,
        spotifyUrl: tracks.spotifyUrl,
        category: curationTracks.category,
        sonicLink: curationTracks.sonicLink,
        linkDimensions: curationTracks.linkDimensions,
        position: curationTracks.position,
      })
      .from(curationTracks)
      .innerJoin(tracks, eq(curationTracks.trackId, tracks.id))
      .innerJoin(artists, eq(tracks.artistId, artists.id))
      .where(eq(curationTracks.curationId, id))
      .orderBy(asc(curationTracks.position)),
    loadAncestry(id, LOCAL_USER),
  ])
  const seed = seedRowsP[0]
  const recRows: RecRow[] = recRowsP

  const grouped: Record<CategoryKey, RecRow[]> = {
    influence: [],
    peer: [],
    descendant: [],
    kinship: [],
  }
  for (const r of recRows) {
    if (r.category in grouped) grouped[r.category as CategoryKey].push(r)
  }

  const crumbs = compressForBreadcrumb(ancestorsP)
  const seedYear = seed?.release ? Number(seed.release.slice(0, 4)) : null
  const total = recRows.length

  // 독의 "04 / 10" 표기용 전체 순번 (카테고리 순서대로 1부터)
  let running = 0
  const positionOf = new Map<string, number>()
  for (const cat of CATEGORY_ORDER) {
    for (const r of grouped[cat]) positionOf.set(r.trackId, ++running)
  }

  return (
    <PlayerProvider>
      <DiggingProvider>
        {/* pb는 하단 독(약 112px)을 비켜 준다 */}
        <main className="mx-auto min-h-screen max-w-[1200px] px-8 py-8 pb-[180px]">
          <Link
            href="/"
            className="font-mono text-sm text-[color:var(--muted-foreground)] transition-colors hover:text-[color:var(--foreground)]"
          >
            ← {m.app.title}
          </Link>

          <div className="mt-3">
            <Breadcrumb
              crumbs={crumbs}
              currentLabel={seed ? `${seed.artist} — ${seed.name}` : `#${id}`}
            />
          </div>

          {/* 시드 히어로 — 커버가 재생 컨트롤 */}
          <section className="mb-16 space-y-8">
            <SeedCoverPlay
              trackId={seed?.id ?? ''}
              name={seed?.name ?? '—'}
              artist={seed?.artist ?? ''}
              spotifyUrl={seed?.spotifyUrl ?? null}
              coverUrl={seed?.coverUrl ?? null}
              alt={`${seed?.album ?? seed?.name ?? ''} cover`}
            >
              <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-[color:var(--muted-foreground)]">
                {m.curation.seedLabel}
              </div>
              <h1
                className="font-display mt-2 mb-2"
                style={{ fontSize: 'clamp(48px, 5vw, 72px)', lineHeight: 1.05 }}
              >
                {seed?.name ?? '—'}
              </h1>
              <div className="font-mono text-sm uppercase tracking-[0.15em] text-[color:var(--muted-foreground)]">
                {seed?.artist ?? ''}
              </div>
              <div className="font-mono mt-1 text-xs" style={{ color: 'rgba(244,239,230,0.35)' }}>
                {seed?.album ?? '—'}
                {seedYear ? ` · ${seedYear}` : ''}
              </div>
            </SeedCoverPlay>

            {curation.lineageNotes ? (
              <blockquote
                className="font-korean-serif italic border-l pl-6"
                style={{
                  borderColor: 'var(--border)',
                  // 모바일에서 24px는 한 줄에 열 글자도 안 들어간다. 뷰포트에
                  // 따라 16 ~ 24px로 접는다.
                  fontSize: 'clamp(16px, 2.2vw, 24px)',
                  lineHeight: 1.65,
                  color: 'rgba(244,239,230,0.85)',
                  maxWidth: 800,
                  paddingTop: 8,
                  paddingBottom: 8,
                }}
              >
                {stripMarkdownEmphasis(curation.lineageNotes)}
              </blockquote>
            ) : null}
          </section>

          {/* 네 섹션. kinship 앞에서 한 번 숨을 고른다. */}
          {CATEGORY_ORDER.map((cat) => {
            const items = grouped[cat]
            if (items.length === 0) return null
            const isKinship = cat === 'kinship'
            return (
              <section key={cat} className="mb-12" style={{ paddingTop: isKinship ? 48 : 0 }}>
                {isKinship ? (
                  <div
                    className="font-serif italic mb-5 text-sm tracking-[0.05em]"
                    style={{ color: 'var(--muted-foreground)' }}
                  >
                    {m.curation.kinshipKicker}
                  </div>
                ) : null}

                <div className="mb-1 flex items-center gap-4">
                  <h2 className="font-mono whitespace-nowrap text-[10px] uppercase tracking-[0.15em] text-[color:var(--muted-foreground)]">
                    {m.curation.categories[cat]} · {m.curation.categoriesEn[cat]} {items.length}
                  </h2>
                  <div
                    aria-hidden
                    className="h-px flex-1"
                    style={{ background: 'linear-gradient(to right, var(--border) 60%, transparent)' }}
                  />
                </div>

                <div>
                  {items.map((r) => (
                    <TrackEntry
                      key={r.trackId}
                      id={r.trackId}
                      index={positionOf.get(r.trackId) ?? 0}
                      total={total}
                      name={r.trackName}
                      artist={r.artist}
                      album={r.album}
                      year={r.displayYear ?? (r.release ? Number(r.release.slice(0, 4)) : null)}
                      coverUrl={r.coverUrl}
                      spotifyUrl={r.spotifyUrl}
                      note={r.sonicLink}
                      dimensions={r.linkDimensions}
                      section={m.curation.categories[cat]}
                      parentCurationId={id}
                    />
                  ))}
                </div>
              </section>
            )
          })}

          <footer className="font-mono border-t border-[color:var(--border)] py-8 text-center text-xs text-[color:var(--muted-foreground)]">
            curation #{curation.id} · {formatAbsKst(curation.createdAt)}
          </footer>
        </main>
      </DiggingProvider>
    </PlayerProvider>
  )
}
