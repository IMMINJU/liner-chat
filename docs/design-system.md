# 디자인 시스템

다크 테마 하나. 라이트 모드도 `prefers-color-scheme`도 지원하지 않는다.
2026-08-16에 상세 페이지를 다시 그렸고 시각 언어는 그대로 유지했다.

## 팔레트

`app/globals.css`의 `:root`가 원본이다.

```
--background      #0B0B0E      --teal      #3B6B73   칩 테두리, 재생 중 마커
--background-alt  #15151A      --mustard   #C9A65D   강조 전부
--foreground      #F4EFE6      --film-red  #A1342A   에러
--border          rgba(244,239,230,0.10)
--muted-foreground rgba(244,239,230,0.60)
```

**강조는 mustard 하나다.** 곡 설명, 재생 중 링과 이퀄라이저, 입력 포커스 밑줄, 워드마크 점.
우리 UI에 초록(`#1DB954`)은 쓰지 않는다. 화면에 남은 유일한 초록은 임베드 안의 재생 버튼이고
그건 우리가 못 바꾼다.

## 타이포

`app/layout.tsx`가 next/font로 6종을 싣는다. 새 폰트 추가 금지.

| 변수 | 폰트 | 쓰는 곳 |
|---|---|---|
| `--font-display` | DM Serif Display | 시드 곡 제목 (clamp 48~72px) |
| `--font-serif` | Playfair Display | 트랙 제목 (clamp 20~26px), `the crossing` 부제 |
| `--font-mono` | JetBrains Mono | 메타 전부. 아티스트·앨범·연도·인덱스·섹션 라벨·breadcrumb·푸터 |
| `--font-korean-serif` | Noto Serif KR | 한국어 본문. 큐레이터 노트, 곡 설명 (이탤릭) |
| `--font-korean-sans` | Noto Sans KR | 한국어 chrome. 버튼·칩·안내문 |
| `--font-sans` | Inter | 그 외 |

한국어 본문은 뷰포트에 따라 접는다. 큐레이터 노트 `clamp(16px, 2.2vw, 24px)`,
곡 설명 `clamp(14px, 1.6vw, 16px)`.

**글자 크기는 짝수 px만 쓴다. 최소는 8px.** 홀수 값(9·11·13·15·17px)을 쓰지 않는다.
clamp의 최소·최대값도 짝수로 둔다(중간의 vw 구간은 브라우저가 계산하므로 예외).
쓰는 값은 8 / 10 / 12(`text-xs`) / 14(`text-sm`) / 16(`text-base`, 루트) / 18 / 20 /
24 / 26 / 48 / 72px. Tailwind 유틸리티는 루트 16px 기준이라 `text-xs`·`text-sm`·
`text-base`가 각각 12·14·16px로 떨어진다. 새 크기가 필요하면 이 목록에 짝수로 추가한다.

| 자리 | 크기 |
|---|---|
| 하단 독 `now digging` 라벨 | 8px (프로젝트 최소) |
| 트랙 메타(아티스트·앨범·연도), 섹션 헤더, 칩, 시드 라벨, 에러 | 10px |
| 트랙 인덱스, 독 위치 표시 | 12px |
| 시드 곡 제목 | clamp 48~72px |
| 트랙 제목 | clamp 20~26px |

## 질감

- 필름 그레인은 `body::before`에 fixed로 깔린 SVG, 불투명도 3%. 추가 노이즈 금지.
- 칩은 투명 배경 + 1px teal 계열 테두리. 채워진 칩 금지.
- 괘선은 오른쪽으로 페이드하는 1px 그라디언트. 꽉 찬 실선 금지.
- 스크롤바는 6px, 트랙 투명, 손잡이만 `--border`. 이 규칙은 `@layer base` **밖**에 둔다.
  안에 넣으면 컴파일 결과물에서 `-webkit-scrollbar`가 통째로 빠진다(실측).
- 그림자는 시드 커버 한 곳뿐(`0 8px 32px rgba(0,0,0,0.6)`).
- 에러는 모달이 아니라 film-red 왼쪽 2px 선 + 옅은 배경.

## 임베드와 하단 독

임베드(`?theme=0`)는 실측 카드색 `#1F1F1F`, 높이 80px, 반경 약 12px이고 내부는 우리 CSS가 닿지
않는다. **페이지당 하나**만 두고 하단 독에 고정한다. 예전에는 트랙마다 임베드를 렌더해서 한
페이지에 iframe이 10개 깔렸다(큐레이션 246번 실측).

독의 규칙:

- 배경은 `rgba(31,31,31,0.72)`. 임베드 카드와 같은 색이라 액자(테두리·패딩) 없이 그대로 얹는다
- 블러는 걸지 않는다. 투명도만으로 뒤 지면이 비친다
- 위 경계는 1px 괘선이 아니라 위로 72px 그라디언트 번짐
- 재생 전에는 보이지 않는다. 다만 DOM에서 빼지 않는다. 컨트롤러가 그 요소를 물고 있다
- 데스크톱은 3분할(왼쪽 `NOW DIGGING` + `01 / 09` + teal 섹션명, 가운데 임베드, 오른쪽 여백),
  좁은 화면에서는 임베드 한 줄만 남긴다
- `Open in Spotify` 링크를 우리가 걸지 않는다. 임베드 안에 이미 있다

## 재생 제어

곡의 재생 버튼은 우리가 그리고, 누르면 독의 컨트롤러 하나를 갈아끼운다.

`EmbedController.loadEntity(uri)`가 컨트롤러와 iframe을 유지한 채 곡만 바꾼다(2026-08-16 브라우저
실측). 교체하면 `ready`가 다시 발화하므로 그 콜백에서 `play()`를 부르면 이어서 재생된다. 클릭에서
소리까지 약 0.6초. 확인된 메서드는 `loadUri`, `loadEntity`, `play`, `pause`, `resume`,
`togglePlay`, `restart`, `seek`, `addListener`, `removeListener`, `destroy`.

임베드를 숨기고 우리 UI로만 재생하는 것도 되지만 하지 않는다. Spotify 개발자 약관이 임베드를
가리는 것을 허용하지 않고, 로그인하지 않은 사용자가 30초에서 끊기는 이유를 설명하는 `Preview`
라벨이 임베드 안에 있으며, 재생이 실패했을 때 보여줄 화면이 없어진다.

## 상세 페이지 구성

`app/curations/[id]/page.tsx` + `components/SeedHero.tsx` + `components/TrackEntry.tsx`.

**시드 히어로** — 커버(clamp 140~200px)가 재생 컨트롤이다. hover에 흰 링, 재생 중에는 mustard 링.
커버 아래 진행선은 두지 않는다. 임베드 안에 이미 Spotify 진행 바가 있다.

**큐레이터 노트** — 왼쪽 1px 괘선 + 한국어 세리프 이탤릭, 최대 800px.

**섹션 헤더** — mono 대문자로 `뿌리가 된 곡 · INFLUENCES 3` + 오른쪽으로 페이드하는 괘선.
kinship 앞에만 48px 여백과 Playfair 이탤릭 `the crossing`을 둔다. 이 페이지의 전환점이다.

**트랙 항목** — 카드가 아니다. `36px 인덱스 · 72px 커버 · 본문` 3열이고 아래 헤어라인 하나로 나뉜다.

- 인덱스 번호가 재생 어포던스다. hover하면 재생 삼각형, 재생 중이면 mustard 이퀄라이저 막대 세 개
  (주기 0.9 / 1.15 / 1.4초, `prefers-reduced-motion`이면 정지)
- 재생 히트 영역은 본문 전체다. 제목·설명·커버 아무 데나 눌러도 재생된다. 액션 줄만 전파를 막는다
- 커버는 항상 제 색이다. 어둡게 덮거나 불투명도를 낮추지 않는다
- 재생 중인 항목은 왼쪽 여백에 teal 세로 마커, 제목 굵기 600
- 설명은 mustard 이탤릭, 최대 620px

## 카테고리 표시 이름

내부 enum(`influence`/`peer`/`descendant`/`kinship`)과 DB·프롬프트·API 계약은 그대로 두고 화면
문구만 바꿨다. `친족`은 일상에서 잘 안 쓰는 말이라 걷어냈다.

| enum | 한국어 | mono 병기 |
|---|---|---|
| influence | 뿌리가 된 곡 | INFLUENCES |
| peer | 같은 시기의 곡 | CONTEMPORARIES |
| descendant | 이어받은 곡 | DESCENDANTS |
| kinship | **멀리서 닮은 곡** | KINSHIP |

화면상 `시드 곡`은 `SEED`, 디깅 버튼은 `더 파보기`.

## 홈

- 입력창 밑줄은 포커스에서 mustard로 바뀐다
- 큐레이션 중에는 진행 막대가 그 밑줄 자리에 겹쳐 자란다. 별도 막대를 아래에 그리지 않는다
  (`CurationProgress`의 `variant='bar' | 'text'`)
- 예시 알약은 곡 이름만 적는다. 문장은 `lib/messages.ts`의 `seedChips[].query`에 있다

## 한글 곡 제목

Spotify 검색에 `Accept-Language: ko-KR`을 붙이면 로컬라이즈된 표기가 온다(`한로로 입춘` →
헤더 없이 `Let Me Love My Youth`, 붙이면 `입춘`. 트랙 ID는 같고 `market`은 영향 없음).

**표시용 경로에만 붙인다.** `lib/spotify/catalog.ts`의 `verifyTrack`은 Sonnet이 제안한 영문
제목과 정확 일치로 비교하므로 거기 붙이면 멀쩡한 곡이 조용히 드랍된다.
