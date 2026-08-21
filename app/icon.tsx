import { ImageResponse } from 'next/og'

/**
 * 브라우저 탭 파비콘. 빌드 때 정적 자산으로 렌더된다.
 *
 * 표식은 워드마크의 두 요소를 그대로 줄인 것이다 — 굵은 `L`과 레몬색 점.
 * 32px에서 점이 사라지지 않게 지름을 7px로 크게 잡았다. 지면은 아이보리가
 * 아니라 leaf다 — 밝은 파비콘은 밝은 브라우저 크롬에 묻힌다.
 */
export const size = { width: 32, height: 32 }
export const contentType = 'image/png'

export default function Icon() {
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
          fontSize: 24,
          fontWeight: 800,
          letterSpacing: '-0.04em',
          position: 'relative',
        }}
      >
        <div style={{ display: 'flex', paddingRight: 6, paddingBottom: 1 }}>L</div>
        <div
          style={{
            position: 'absolute',
            right: 5,
            bottom: 8,
            width: 7,
            height: 7,
            borderRadius: 999,
            background: '#F2C230',
          }}
        />
      </div>
    ),
    size
  )
}
