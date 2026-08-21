import Link from 'next/link'
import type { DisplayCrumb } from '@/lib/ancestry'

/**
 * 디깅 체인. 지나온 큐레이션을 옅은 pill로, 지금 보고 있는 곡을 잎색 pill로 둔다.
 * 체인이 길면 가운데를 `…`로 접는다(compressForBreadcrumb가 이미 접어서 준다).
 *
 * 체인 위쪽 아티스트는 아래 추천에서 제외되므로, 이 줄이 "이미 지나온 곳" 표시
 * 역할을 같이 한다.
 */
export function Breadcrumb({
  crumbs,
  currentLabel,
}: {
  crumbs: DisplayCrumb[]
  currentLabel: string
}) {
  if (crumbs.length === 0) return null
  return (
    <nav aria-label="digging chain" className="flex flex-wrap items-center gap-2.5">
      {crumbs.map((c, i) => (
        <span key={i} className="flex items-center gap-2.5">
          {c.kind === 'gap' ? (
            <span aria-hidden className="tnum px-1 text-base text-[color:rgba(38,49,42,0.45)]">
              …
            </span>
          ) : (
            <Link
              href={`/curations/${c.curationId}`}
              className="font-korean rounded-full bg-tint px-4.5 py-2.5 text-[15px] font-medium text-leaf-deep transition-colors duration-200 hover:bg-lime focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-leaf"
            >
              {c.seedLabel}
            </Link>
          )}
          <span aria-hidden className="tnum text-base text-[color:rgba(38,49,42,0.45)]">
            ›
          </span>
        </span>
      ))}
      <span className="font-korean rounded-full bg-leaf px-4.5 py-2.5 text-[15px] font-bold text-ink-inverse">
        {currentLabel}
      </span>
    </nav>
  )
}
