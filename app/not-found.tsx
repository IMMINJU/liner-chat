import Link from 'next/link'
import { messages as m } from '@/lib/messages'

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-[1440px] items-center px-5 py-9 sm:px-12 lg:px-18">
      <section className="flex w-full flex-col items-start gap-6 rounded-[3rem] bg-leaf p-10 sm:p-16">
        <span
          className="font-display font-extrabold leading-none text-lemon"
          style={{ fontSize: 'clamp(72px, 12vw, 140px)', letterSpacing: '-0.04em' }}
        >
          404
        </span>
        <h1
          className="font-korean font-black leading-tight text-ink-inverse"
          style={{ fontSize: 'clamp(26px, 3.4vw, 38px)', letterSpacing: '-0.02em' }}
        >
          {m.notFoundPage.title}
        </h1>
        <p className="font-korean max-w-[560px] text-lg font-medium leading-relaxed text-[color:rgba(251,250,243,0.85)]">
          {m.notFoundPage.body}
        </p>
        <Link
          href="/"
          className="font-korean inline-flex h-14 items-center rounded-full bg-lemon px-8 text-[17px] font-bold text-ink transition-transform duration-200 hover:-translate-y-0.5 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-ink-inverse"
        >
          {m.notFoundPage.action}
        </Link>
      </section>
    </main>
  )
}
