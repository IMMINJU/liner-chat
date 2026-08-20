import { ImageResponse } from 'next/og'

/**
 * Apple touch icon — iOS 홈 화면, Safari 고정 탭, 공유 시트.
 * 파비콘과 같은 구성이되 180px이라 워드마크를 통째로 쓴다.
 *
 * iOS가 모서리를 알아서 깎으므로 여기서 반경을 주지 않는다(주면 이중으로 깎여
 * 지면색 테두리가 생긴다).
 */
export const size = { width: 180, height: 180 }
export const contentType = 'image/png'

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#3F7A4E',
          color: '#FBFAF3',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <div
            style={{
              display: 'flex',
              fontSize: 86,
              fontWeight: 800,
              lineHeight: 1,
              letterSpacing: '-0.04em',
            }}
          >
            Liner
          </div>
          <div
            style={{
              width: 16,
              height: 16,
              borderRadius: 999,
              background: '#F2C230',
              marginLeft: 8,
              marginBottom: 6,
            }}
          />
        </div>
      </div>
    ),
    size
  )
}
