# API Contracts — 라우트 입출력 명세

라우트 단위 계약. 코드보다 이 문서를 먼저 본다. 변경 시 코드와 함께.
로그인 없는 단일 사용자 모드 기준의 **현행** 문서 — 과거의 auth/sync/playlist 라우트는
제거됐다 ([auth-flow.md](auth-flow.md)에 역사 기록).

| 라우트 | 메서드 | 인증 | 비고 |
|--------|--------|------|------|
| `/api/chat` | POST | 없음 (단일 익명 사용자) | 자연어 → 의도 분기, 또는 선택된 track_id로 바로 큐레이션 |
| `/api/curate` | POST | 없음 (단일 익명 사용자) | 친족 큐레이션 직접 호출 (디깅 체인) |
| `/api/tracks/search` | GET | 없음 | 메인 입력창의 시드 곡 선택 목록(Spotify 공개 검색, 앱 토큰) |

chat/curate는 `maxDuration = 120`, tracks/search는 15 (Fluid Compute).

## 요청 가드 (`lib/guard.ts`, 2026-08-16)

로그인이 없어 세 라우트 모두 공개다. 큐레이션 1건 ≈ $0.13·70초라 서버에서 IP별·전역 호출 수와 24시간 추정
지출을 DB(`api_requests` + `curations.pipeline_stats.usage`)로 세어 **LLM을 부르기 전에** 거절한다.
기본 한도(env로 조정): IP 10분 4건·24시간 25건, 전역 1시간 20건·24시간 60건, 24시간 추정 지출 $8(캘리브레이션·
벤치 제외), 같은 시드 10분 안 재요청은 기존 결과로 안내, 곡 검색 IP당 분당 30. `GUARD_DISABLED=1`이면 전부 끔.
거절 응답: chat → `kinship_curate_failed` + code `rate_limited`/`budget_exhausted`(429, Retry-After) 또는
`kinship_curate_cached { curationId }`(중복); curate → `{ ok:false, code, curationId? }`(429); search →
`{ ok:false, error:'rate_limited' }`(429). 요청 행은 시작 시 outcome=null로 기록돼 진행 중인 요청도 셈에 든다.
DB가 죽어 있으면 가드는 통과시킨다(가드가 서비스를 멈추면 안 된다). Anthropic 콘솔의 지출 한도·Vercel 방화벽은
별개의 마지막 방어선. 각 페이지(서버 컴포넌트)는 별도 —
페이지는 자체 DB 조회.

## `POST /api/chat`

### Request

```ts
{ message?: string; seedTrackId?: string }
```

`message`: 사용자 자연어 한 줄. `seedTrackId`: 메인 입력창의 곡 선택 목록(`/api/tracks/search`)에서 고른
Spotify track id — 있으면 **intent 분류를 건너뛰고** 그 곡을 시드로 바로 큐레이션한다(`message`는 userNote
조향 힌트로만). 둘 다 비어 있으면 400. (2026-08-16: 시드 오추출을 UI에서 원천 제거하는 경로)

### Response (200)

`ChatResponse` discriminated union (`kind` 필드, `app/api/chat/route.ts`가 원본; 2026-08-16 `kinship_curate_cached { curationId }` 추가 — 가드의 같은 시드 중복 안내):

```ts
type ChatResponse =
  | ({ kind: 'kinship_curate' } & Omit<CurateOk, 'ok'>)   // 성공 큐레이션
  | { kind: 'kinship_curate_failed'; code: string; message: string }
  | { kind: 'small_talk'; notice: string }
  | { kind: 'error'; error: string }
```

`kinship_curate_failed.code`는 아래 `/api/curate`의 오류 코드와 동일 도메인
(`seed_not_found` | `llm_failed` | `all_dropped` | `unknown`).

### 오류

- 400 → `{ kind: 'error', error: '...' }` (JSON 파싱 실패, 빈 입력)
- 500 → `{ kind: 'error', error: '...' }` (예외)

### 흐름

0. `seedTrackId`가 있으면 → `runCuration({ seed: { type: 'track_id', track_id }, query: message ?? null })` (110s race), 아래 생략.
1. `classifyIntent(message)` — Haiku, 8s 로컬 타임아웃, 실패 시 `small_talk` 폴백.
2. intent.kind 분기:
   - `kinship_curate` → `runCuration({ seed: intent.seed, query: message, depth, reference?, focus? })` (110s race) — reference/focus는 intent가 채웠을 때만([intent-prompt.md](intent-prompt.md))
   - `small_talk` → guidance notice

## `GET /api/tracks/search?q=<가수 제목>`

Spotify 공개 `/v1/search`(앱 토큰, type=track, limit 16)를 호출해 카라오케/트리뷰트 잡음(`isNoiseCandidate`, 시드
해석과 같은 규칙)을 빼고 같은 곡의 리마스터/싱글 중복은 (아티스트, 꼬리 제거 제목)로 접어 **최대 8건**을 돌려준다.
순위는 Spotify 순서 그대로. `q`가 2자 미만이면 빈 목록.

```ts
{ ok: true; items: { id: string; name: string; artist: string; album: string; year: number | null; coverUrl: string | null }[] }
| { ok: false; error: 'search_failed' }   // 502
```

클라이언트(`components/HomeChat.tsx`)는 입력 2자 이상에서 280ms 디바운스로 호출하고, 목록(`SeedSuggestions`)에서
↑↓/Enter/클릭으로 고르면 `/api/chat`에 `seedTrackId`로 보낸다. 목록 없이 Enter면 종전대로 문장 전송.

## `POST /api/curate`

채팅 우회용. 디깅 체인에서 카드의 trackId를 직접 시드로 지정해 호출.

### Request

```ts
{
  seed:
    | { type: 'track_id'; track_id: string }       // 디깅 체인용 (Spotify track id)
    | { type: 'track_text'; track_query: string
        artist_hint?: string; track_hint?: string } // 경계 확실할 때만 — 필드필터 tier 활성화
  query?: string                                    // 자연어 원문 (optional)
  parent_curation_id?: number | null                // 디깅 체인
}
```

zod로 파싱하며, 스키마 위반은 400 + `{ ok: false, code: 'bad_request', message }`.
(과거의 `auto_top_recent`/`auto_dormant_liked` 시드는 라이브러리 폐지와 함께 제거.)

### Response (200)

```ts
type CurateResponse =
  | CurateOk                            // lib/curator.ts의 CurateOk 그대로
  | { ok: false; code: '...'; message: string }
```

`CurateOk`:

```ts
{
  ok: true
  curationId: number
  seed: { id, name, artist, album, year, spotifyUrl, previewUrl }
  lineage_notes: string
  categories: { influence: CurationTrackCard[]; peer: …; descendant: …; kinship: … }
  stats: {
    proposedByLLM: number        // 1차 + 보충 제안 총수
    verifiedOnSpotify: number    // Spotify 매치 규칙 통과 수
    droppedAsDuplicate: number   // 시드/중복/체인 아티스트 드랍
    droppedByDiversity: number   // 아티스트 다양성 캡 드랍
    droppedByInfra: number       // Spotify 인프라 실패(429/5xx/타임아웃, 재시도 후에도)
  }
}
```

`droppedByInfra`는 검증 인프라 장애를 메타데이터 미스매치와 분리해 계측하기 위한
필드다 — 이 값이 튀면 "LLM이 이상해졌다"가 아니라 Spotify 쪽 문제.

### 오류 코드

| code | 의미 | HTTP |
|------|------|------|
| `bad_request` | 요청 스키마 위반 | 400 |
| `seed_not_found` | 시드 해석 실패 (검색 무결과 / track_id 무효) | 200 (ok:false) |
| `llm_failed` | Sonnet 실패·절단·타임아웃·하드캡 | 200 (ok:false) |
| `all_dropped` | verify + 필터로 모든 트랙 드랍 | 200 (ok:false) |
| `unknown` | 기타 예외 | 500 |

ok:false는 원칙적으로 200으로 반환(클라이언트가 메시지 카드 표시). `bad_request`와
예외만 비-200. (`sync_required`는 auto seed 폐지와 함께 제거.)

## 공통 타입

### `TrackCard`

```ts
type TrackCard = {
  id: string
  name: string
  artist: string
  album: string | null
  year: number | null
  spotifyUrl: string | null
  previewUrl: string | null
}
```

### `CurationTrackCard`

TrackCard + 큐레이션 메타:

```ts
type CurationTrackCard = TrackCard & {
  category: 'influence' | 'peer' | 'descendant' | 'kinship'
  sonic_link: string
  link_dimensions: string[]
  coverUrl: string | null
}
```

### `SeedSummary`

```ts
type SeedSummary = {
  id: string
  name: string
  artist: string
  album: string | null
  year: number | null
  spotifyUrl: string | null
  previewUrl: string | null
}
```

## 페이지

### `/curations/[id]` (서버 컴포넌트)

- 세션/로그인 없음. id가 숫자가 아니거나, 존재하지 않거나, `LOCAL_USER` 소유가 아니면 404.
- DB에서 curation + curation_tracks + tracks/artists 조인 로드.
- 브레드크럼: `parent_curation_id` 체인을 따라 조상 표시.
- 카테고리별 섹션 (빈 카테고리는 렌더하지 않음 — peer는 0일 때만 보충 트리거라 보충 실패 시 0이 될 수 있다).
- 각 카드에 `sonic_link`, `link_dimensions` 칩, Spotify 외부 링크, 미리듣기(임베드),
  디깅 버튼(진행 중엔 경과 초 표시).
- 시드 히어로의 앨범 커버를 누르면 재생(`components/SeedCoverPlayer.tsx`, Spotify iFrame API로 임베드
  컨트롤러를 만들어 `play()`/`togglePlay()`; preview_url은 신규 앱에 안 와서 HTML5 오디오는 못 쓴다). 재생 중엔
  커버 링이 Spotify green이고 커버 아래 얇은 진행선이 흐른다. 임베드(재생바)는 **숨긴다**(DOM엔 화면 밖 1px로
  유지 — 컨트롤러가 필요) 하고, 자동재생이 막혀 6초 안에 재생이 안 시작되거나 iFrame API 로드가 실패할 때만 드러낸다.

### 대기 UI (`components/CurationProgress.tsx`)

큐레이션 요청 동안 경과 시각/5:00 상한, 시간 함수 진행 막대(1 − e^(−t/60s), 97%에서 멈춤), 예상 단계 문구
(dossier → 후보 생성 → Spotify 확인 → 판정 → 보충 → 마무리; 스트리밍이 아니라 대략적 순서·소요를 따른 추정)를
보여준다. 클라이언트는 305초에 fetch를 끊고 `pipeline.timedOut` 문구를 낸다. 서버 라우트 캡(120s/110s race)은
그대로다 — 300초까지 실제로 기다리게 하려면 라우트/큐레이터 캡을 따로 올려야 한다(별도 결정).

## 변경 정책

- 라우트 추가/변경 시 이 문서 먼저 갱신, 그 다음 코드.
- 응답 타입 변경은 클라이언트 컴포넌트에 영향. breaking change 신중히.
