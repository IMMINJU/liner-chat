import Link from 'next/link'
import { messages as m } from '@/lib/messages'

function BackArrow() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden className="shrink-0">
      <path
        d="M19 12H5M5 12L11 6M5 12L11 18"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * 워드마크. 굵은 Outfit "Liner" + 레몬색 점 하나.
 * 점은 장식이 아니라 이 제품의 유일한 표식이라 크기·색을 바꾸지 않는다.
 *
 * 상세 페이지에서는 `href`를 줘서 뒤로 가기 pill로 쓴다. 그때는 점 대신
 * 화살표가 앞에 서고 크기가 한 단계 줄어든다.
 */
export function Wordmark({ href }: { href?: string }) {
  if (!href) {
    return (
      <span className="flex items-baseline gap-2 text-ink">
        <span className="font-display text-[30px] leading-none">{m.app.wordmark}</span>
        <span aria-hidden className="h-2.5 w-2.5 shrink-0 self-center rounded-full bg-lemon" />
      </span>
    )
  }
  return (
    <Link
      href={href}
      className="flex items-center gap-2 rounded-full bg-tint px-5 py-3 text-ink transition-colors duration-200 hover:bg-lime focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
    >
      <BackArrow />
      <span className="font-display text-[17px] leading-none">{m.app.wordmark}</span>
    </Link>
  )
}
