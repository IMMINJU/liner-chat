import { and, asc, eq } from 'drizzle-orm'
import { notFound } from 'next/navigation'
import { db } from '@/db/client'
import { artists, curationTracks, curations, tracks } from '@/db/schema'
import { Breadcrumb } from '@/components/Breadcrumb'
import { DiggingProvider } from '@/components/DiggingProvider'
import { PlayerProvider } from '@/components/player/PlayerProvider'
import { SeedCoverPlay } from '@/components/SeedHero'
import { TrackEntry } from '@/components/TrackEntry'
import { Wordmark } from '@/components/Wordmark'
import { compressForBreadcrumb, loadAncestry } from '@/lib/ancestry'
import { cleanLlmText, formatAbsKst, splitLeadSentence } from '@/lib/format'
import { messages as m } from '@/lib/messages'
import { LOCAL_USER } from '@/lib/localUser'

export const dynamic = 'force-dynamic'

const CATEGORY_ORDER = ['influence', 'peer', 'descendant', 'kinship'] as const
type CategoryKey = (typeof CATEGORY_ORDER)[number]

/**
 * 카테고리마다 색을 하나씩 갖는다. 앞의 셋은 지면 위에 번호 원과 3px 괘선으로만
 * 서고, kinship만 레몬색 패널을 깔고 그 안에 들어간다 — 페이지에서 색이 크게
 * 깔리는 곳은 시드 패널과 이 패널 둘뿐이다.
 */
const CATEGORY_STYLE: Record<
  CategoryKey,
  { badge: string; badgeText: string; rule: string; coverTint: string }
> = {
  influence: {
    badge: 'var(--leaf)',
    badgeText: 'var(--ink-inverse)',
    rule: 'var(--leaf)',
    coverTint: 'var(--tint)',
  },
  peer: {
    badge: 'var(--sky)',
    badgeText: 'var(--ink)',
    rule: 'var(--sky)',
    coverTint: 'var(--sky-tint)',
  },
  descendant: {
    badge: 'var(--lime)',
    badgeText: 'var(--ink)',
    rule: 'var(--lime)',
    coverTint: 'var(--tint)',
  },
  kinship: {
    badge: 'var(--ink)',
    badgeText: 'var(--lemon)',
    rule: 'transparent',
    coverTint: 'var(--lemon-tint)',
  },
}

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

  // 독의 "9번째" 표기용 전체 순번 (카테고리 순서대로 1부터)
  let running = 0
  const positionOf = new Map<string, number>()
  for (const cat of CATEGORY_ORDER) {
    for (const r of grouped[cat]) positionOf.set(r.trackId, ++running)
  }

  return (
    <PlayerProvider>
      <DiggingProvider>
        {/* pb는 하단 독(약 112px)을 비켜 준다 */}
        <main className="mx-auto flex min-h-screen max-w-[1440px] flex-col gap-10 px-5 py-9 pb-[180px] sm:px-12 lg:px-18">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-4">
              <Wordmark href="/" />
              <span className="font-korean truncate text-[15px] font-semibold text-[color:var(--muted-foreground)]">
                {seed ? `${seed.artist} · ${seed.name}` : `#${id}`}
              </span>
            </div>
            <span className="font-korean text-sm font-semibold text-[color:var(--muted-foreground)]">
              {m.curation.label(curation.id)}
            </span>
          </div>

          <Breadcrumb crumbs={crumbs} currentLabel={seed ? `${seed.artist} · ${seed.name}` : `#${id}`} />

          {/* 시드 히어로 — 잎색 패널, 커버가 재생 컨트롤 */}
          <SeedCoverPlay
            trackId={seed?.id ?? ''}
            name={seed?.name ?? '—'}
            artist={seed?.artist ?? ''}
            spotifyUrl={seed?.spotifyUrl ?? null}
            coverUrl={seed?.coverUrl ?? null}
            alt={`${seed?.album ?? seed?.name ?? ''} cover`}
          >
            <span className="font-display w-fit rounded-full bg-lemon px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] text-ink">
              {m.curation.seedLabel}
            </span>
            <h1
              className="font-display font-extrabold text-ink-inverse"
              style={{ fontSize: 'clamp(44px, 6vw, 88px)', lineHeight: 0.96, letterSpacing: '-0.03em' }}
            >
              {seed?.name ?? '—'}
            </h1>
            <span className="font-display text-xl font-semibold text-[color:rgba(251,250,243,0.92)] sm:text-[22px]">
              {seed?.artist ?? ''}
            </span>
            <span className="font-korean text-[15px] font-medium text-[color:rgba(251,250,243,0.8)]">
              {seed?.album ?? '—'}
              {seedYear ? ` · ${seedYear}` : ''}
            </span>
          </SeedCoverPlay>

          {/*
           * 큐레이터 노트. 이 큐레이션이 무엇을 하려는지 말하는 문장이라 트랙 목록보다
           * 먼저 읽혀야 한다. 지면 위에 그냥 두면 섹션 사이의 문단처럼 지나쳐서, 흰 카드로
           * 띄우고 라벨을 잎색으로 채웠다.
           */}
          {curation.lineageNotes ? (
            <section className="flex w-full max-w-[900px] flex-col gap-5 rounded-[2.5rem] bg-card p-7 sm:p-10">
              <span className="font-display w-fit rounded-full bg-leaf px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] text-ink-inverse">
                {m.curation.notesLabel}
              </span>
              {(() => {
                const { lead, rest } = splitLeadSentence(cleanLlmText(curation.lineageNotes))
                return (
                  <div className="flex flex-col gap-4">
                    <p
                      className="font-korean font-bold text-ink"
                      style={{ fontSize: 'clamp(20px, 2vw, 28px)', lineHeight: 1.5 }}
                    >
                      {lead}
                    </p>
                    {rest ? (
                      <p className="font-korean text-[17px] leading-[1.85] text-[color:rgba(38,49,42,0.78)]">
                        {rest}
                      </p>
                    ) : null}
                  </div>
                )
              })()}
            </section>
          ) : null}

          {CATEGORY_ORDER.map((cat) => {
            const items = grouped[cat]
            if (items.length === 0) return null
            const style = CATEGORY_STYLE[cat]
            const isKinship = cat === 'kinship'

            const header = (
              <div className="flex flex-wrap items-center gap-4 sm:gap-5">
                <span
                  className="font-display flex h-14 w-14 shrink-0 items-center justify-center rounded-full text-[21px] font-extrabold sm:h-16 sm:w-16 sm:text-2xl"
                  style={{ background: style.badge, color: style.badgeText }}
                >
                  {String(CATEGORY_ORDER.indexOf(cat) + 1).padStart(2, '0')}
                </span>
                <h2
                  className="font-display font-extrabold text-ink"
                  style={{ fontSize: 'clamp(26px, 3vw, 38px)', letterSpacing: '-0.025em' }}
                >
                  {m.curation.categories[cat]}
                </h2>
                <span
                  aria-hidden
                  className="hidden h-[3px] flex-1 rounded-full sm:block"
                  style={{ background: style.rule }}
                />
                <span
                  className="font-korean rounded-full px-5 py-2.5 text-sm font-semibold"
                  style={{ background: style.badge, color: style.badgeText }}
                >
                  {m.curation.trackCount(items.length)}
                </span>
              </div>
            )

            const list = (
              <div className="flex flex-col gap-3">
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
                    coverTint={style.coverTint}
                    parentCurationId={id}
                  />
                ))}
              </div>
            )

            if (!isKinship) {
              return (
                <section key={cat} className="flex flex-col gap-6">
                  {header}
                  {list}
                </section>
              )
            }

            return (
              <section key={cat} className="flex flex-col gap-7 rounded-[3rem] bg-lemon p-6 sm:p-10">
                <div className="flex flex-col gap-5">
                  <span className="font-display w-fit rounded-full bg-ink px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.16em] text-lemon">
                    {m.curation.kinshipKicker}
                  </span>
                  {header}
                  <p className="font-korean max-w-[760px] text-lg font-medium leading-relaxed text-ink">
                    {m.curation.kinshipLead}
                  </p>
                </div>
                {list}
              </section>
            )
          })}

          <footer className="font-korean py-2 text-center text-sm font-medium text-[color:var(--muted-foreground)]">
            {m.curation.label(curation.id)} · {formatAbsKst(curation.createdAt)}
          </footer>
        </main>
      </DiggingProvider>
    </PlayerProvider>
  )
}
