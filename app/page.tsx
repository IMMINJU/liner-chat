import { desc, eq } from 'drizzle-orm'
import Link from 'next/link'
import { db } from '@/db/client'
import { artists, curations, tracks } from '@/db/schema'
import { HomeChat } from '@/components/HomeChat'
import { Wordmark } from '@/components/Wordmark'
import { formatRelativeKo } from '@/lib/format'
import { LOCAL_USER } from '@/lib/localUser'
import { messages as m } from '@/lib/messages'

export const dynamic = 'force-dynamic'

export default async function Home() {
  const recentCurations = await db
    .select({
      id: curations.id,
      createdAt: curations.createdAt,
      trackName: tracks.name,
      artistName: artists.name,
      coverUrl: tracks.albumCoverUrl,
    })
    .from(curations)
    .innerJoin(tracks, eq(curations.seedTrackId, tracks.id))
    .innerJoin(artists, eq(tracks.artistId, artists.id))
    .where(eq(curations.userId, LOCAL_USER))
    .orderBy(desc(curations.createdAt))
    .limit(4)

  return (
    <main className="mx-auto flex min-h-screen max-w-[1440px] flex-col gap-11 px-5 py-9 sm:px-12 lg:px-18">
      <div className="flex items-center justify-between">
        <Wordmark />
        <span className="font-korean rounded-full bg-tint px-5 py-3 text-sm font-semibold text-ink">
          {m.app.noLogin}
        </span>
      </div>

      <HomeChat />

      {/*
       * 최근 디깅. 홈에서 색이 크게 깔리는 유일한 자리라 잎색 패널로 둔다.
       * 기록이 없으면 같은 패널 안에 빈 상태 문구가 들어간다(자리를 비우면
       * 페이지 아래가 허전해서 색의 무게가 위로 쏠린다).
       */}
      <section className="mt-auto flex flex-col gap-6 rounded-[2.75rem] bg-leaf p-8 sm:p-9">
        <div className="flex flex-wrap items-baseline gap-4">
          <h2 className="font-display text-[28px] text-ink-inverse">{m.chat.recentHeading}</h2>
          <span className="font-korean text-[15px] font-medium text-[color:rgba(251,250,243,0.85)]">
            {recentCurations.length > 0 ? m.chat.recentSubheading : m.chat.recentEmpty.body}
          </span>
        </div>

        {recentCurations.length > 0 ? (
          <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {recentCurations.map((c) => (
              <Link
                key={c.id}
                href={`/curations/${c.id}`}
                className="flex min-w-0 items-center gap-3.5 rounded-[1.75rem] bg-ink-inverse p-3.5 pr-5 transition-transform duration-200 hover:-translate-y-0.5 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-lemon"
              >
                {c.coverUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={c.coverUrl}
                    alt=""
                    width={56}
                    height={56}
                    loading="lazy"
                    className="h-14 w-14 shrink-0 rounded-2xl object-cover"
                  />
                ) : (
                  <span aria-hidden className="h-14 w-14 shrink-0 rounded-2xl bg-tint" />
                )}
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-display truncate text-[19px] text-ink">{c.trackName}</span>
                  <span className="font-korean truncate text-sm font-medium text-[color:var(--muted-foreground)]">
                    {c.artistName} · {formatRelativeKo(c.createdAt)}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        ) : null}
      </section>
    </main>
  )
}
