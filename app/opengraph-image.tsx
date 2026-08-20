import { ImageResponse } from 'next/og'

/**
 * 기본 OG 이미지 — 따로 덮어쓰지 않는 모든 페이지가 이걸 쓴다.
 *
 * 구성은 홈 히어로를 따라간다. 밝은 지면 위에 큰 잉크 헤드라인, 오른쪽으로
 * 잎색 패널이 화면 밖으로 흘러나가고 그 안에 레몬색 재생 원이 앉는다. 아래에
 * 네 카테고리를 각자의 색 pill로 늘어놓아 이 제품이 뭘 하는지 한 장에서
 * 보이게 했다.
 *
 * 글자는 라틴만 쓴다. ImageResponse의 기본 폰트에 한글 글리프가 없어서
 * 한국어를 넣으면 두부가 뜬다(폰트 파일을 직접 실어야 하는데, OG 한 장 때문에
 * 번들에 폰트를 넣지 않는다).
 *
 * 1200×630은 Open Graph 표준이다 (Facebook / LinkedIn / Slack / Discord가
 * 이 비율을 가정한다). Twitter의 summary_large_image도 이 크기를 받는다.
 */
export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'
export const alt =
  'Liner Chat — start from one track and follow its roots, contemporaries, descendants and distant kin.'

const CATEGORIES = [
  { label: 'INFLUENCES', bg: '#3F7A4E', fg: '#FBFAF3' },
  { label: 'CONTEMPORARIES', bg: '#8FC3DC', fg: '#26312A' },
  { label: 'DESCENDANTS', bg: '#BCD24A', fg: '#26312A' },
  { label: 'KINSHIP', bg: '#F2C230', fg: '#26312A' },
]

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          background: '#F5F4EC',
          color: '#26312A',
          fontFamily: 'sans-serif',
          position: 'relative',
        }}
      >
        {/* 오른쪽으로 흘러나가는 잎색 패널. 시드 히어로와 같은 모양이다. */}
        <div
          style={{
            position: 'absolute',
            right: -120,
            top: 96,
            width: 520,
            height: 438,
            borderRadius: 72,
            background: '#3F7A4E',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              width: 132,
              height: 132,
              borderRadius: 999,
              background: '#F2C230',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <div
              style={{
                width: 0,
                height: 0,
                borderTop: '26px solid transparent',
                borderBottom: '26px solid transparent',
                borderLeft: '44px solid #26312A',
                marginLeft: 12,
              }}
            />
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            padding: '64px 72px',
            width: 780,
            position: 'relative',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <span style={{ fontSize: 40, fontWeight: 800, letterSpacing: '-0.03em' }}>
              Liner
            </span>
            <div
              style={{
                width: 14,
                height: 14,
                borderRadius: 999,
                background: '#F2C230',
                marginLeft: 10,
              }}
            />
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              fontSize: 82,
              fontWeight: 800,
              lineHeight: 1.05,
              letterSpacing: '-0.035em',
            }}
          >
            <span>Follow the kinship.</span>
            <span style={{ color: '#3F7A4E' }}>Across genre, era, country.</span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', marginBottom: 28 }}>
              {CATEGORIES.map((c) => (
                <div
                  key={c.label}
                  style={{
                    display: 'flex',
                    background: c.bg,
                    color: c.fg,
                    fontSize: 17,
                    fontWeight: 700,
                    letterSpacing: '0.08em',
                    borderRadius: 999,
                    padding: '11px 20px',
                    marginRight: 10,
                  }}
                >
                  {c.label}
                </div>
              ))}
            </div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                fontSize: 20,
                fontWeight: 500,
                color: 'rgba(38, 49, 42, 0.66)',
              }}
            >
              <span>liner-chat.vercel.app</span>
              <span>no login needed</span>
            </div>
          </div>
        </div>
      </div>
    ),
    size
  )
}
