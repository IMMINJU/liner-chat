import type { Metadata, Viewport } from 'next'
import { Bricolage_Grotesque, Gothic_A1 } from 'next/font/google'
import './globals.css'

/*
 * 폰트 2종 (2026-08-21 개편). Bricolage Grotesque가 라틴·숫자, Gothic A1이 한국어.
 * 이전의 DM Serif / Playfair / Inter / JetBrains Mono / Noto Serif KR은 전부
 * 뺐다 — 세리프와 모노는 어두운 필름 톤에 맞춘 것이라 밝은 지면·둥근 면과
 * 어긋난다. 근거는 docs/design-system.md.
 *
 * 여기 두 호출만 갈아끼우면 폰트가 바뀐다 — 컴포넌트는 `--font-display` /
 * `--font-korean` 두 변수만 참조한다.
 *
 * next/font는 각 `--font-*` 변수를 "패밀리 하나 + 제네릭"으로만 낸다. `fallback`
 * 옵션은 평범한 문자열만 넣으므로 `fallback: ['Noto Sans KR']`은 죽은 참조가
 * 된다(next/font가 해시된 패밀리명을 쓰기 때문). 그래서 아래 인라인 style에서
 * 한국어 폰트의 *실제* 해시명(`.style.fontFamily`)을 체인에 끼워 넣는다.
 */
const display = Bricolage_Grotesque({
  variable: '--font-display',
  subsets: ['latin'],
  display: 'swap',
})
const korean = Gothic_A1({
  variable: '--font-korean',
  weight: ['400', '500', '700', '900'],
  subsets: ['latin'],
  display: 'swap',
})

const SITE = {
  title: 'Liner Chat',
  // 로그인이 없는 단일 사용자 모드라 "내 Spotify 라이브러리" 표현은 사실이
  // 아니다(docs/auth-flow.md). 실제 동작대로 고쳐 둔다.
  description:
    '좋아하는 곡 하나에서 시작해 그 곡의 뿌리·동시대·후속, 그리고 장르도 시대도 다른데 같은 원형을 쓰는 곡까지 따라가는 대화형 음악 큐레이터. 로그인 없이 바로 씁니다.',
  url: 'https://liner-chat.vercel.app',
} as const

export const metadata: Metadata = {
  // metadataBase resolves relative URLs in openGraph.images / twitter.images
  // so the dynamically-generated /opengraph-image.png gets an absolute URL
  // when crawlers fetch it.
  metadataBase: new URL(SITE.url),
  title: {
    default: SITE.title,
    template: '%s · Liner Chat',
  },
  description: SITE.description,
  applicationName: SITE.title,
  authors: [{ name: 'minju' }],
  creator: 'minju',
  publisher: 'minju',
  keywords: [
    '음악 추천',
    '음악 큐레이션',
    '디깅',
    'liner notes',
    '비슷한 노래 찾기',
    'Spotify',
    'music curation',
    'music discovery',
    'kinship',
    'digging',
  ],
  category: 'music',
  openGraph: {
    type: 'website',
    siteName: SITE.title,
    title: `${SITE.title} — 한 곡에서 시작하는 음악 디깅`,
    description: SITE.description,
    url: SITE.url,
    locale: 'ko_KR',
    // opengraph-image.tsx is picked up automatically; Next fills images/alt
    // from that file's `size` / `alt` exports.
  },
  twitter: {
    card: 'summary_large_image',
    title: `${SITE.title} — 한 곡에서 시작하는 음악 디깅`,
    description: SITE.description,
    creator: '@minju',
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-image-preview': 'large',
      'max-snippet': -1,
      'max-video-preview': -1,
    },
  },
  alternates: {
    canonical: SITE.url,
  },
  formatDetection: {
    telephone: false,
    address: false,
    email: false,
  },
}

// `viewportFit: 'cover'` lets the page paint behind iOS notches; combined
// with the safe-area paddings in globals.css and the dvh-based min-heights,
// the address bar collapsing/expanding on mobile no longer clips content.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  // 지면색과 같아야 iOS에서 주소창 색이 화면과 이어진다.
  themeColor: '#F5F4EC',
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // 라틴 패밀리를 앞에, 한국어 패밀리의 *실제* 해시명을 뒤에 두는 체인.
  // `.style.fontFamily`가 브라우저가 아는 이름(`__Gothic_A1_335abd86`)을 준다.
  const fontOverrides = `:root {
    --font-display: ${display.style.fontFamily}, ${korean.style.fontFamily}, sans-serif;
    --font-korean: ${korean.style.fontFamily}, ${display.style.fontFamily}, sans-serif;
  }`

  return (
    <html
      lang="ko"
      className={[display.variable, korean.variable, 'h-full antialiased'].join(' ')}
    >
      <head>
        <style dangerouslySetInnerHTML={{ __html: fontOverrides }} />
      </head>
      <body className="min-h-full">{children}</body>
    </html>
  )
}
