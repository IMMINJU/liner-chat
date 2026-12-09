# Curation Pipeline — 친족 큐레이션 흐름 명세

사용자 입력 → 추천 카드 → 디깅 체인까지의 단계별 명세. 로그인 없는 단일 사용자 모드
(`LOCAL_USER`) 기준의 **현행** 문서다. 과거의 라이브러리 동기화/모드 1/플레이리스트
저장 흐름은 [auth-flow.md](auth-flow.md)에 역사 기록으로만 남아 있다.

```
[chat input] → [intent classify (Haiku)] → [seed resolve] → [seed context ∥ chain context]
   → [kinship LLM (Sonnet)] → [Spotify verify (tiered)] → [dedupe/diversify]
   → [보충 (조건부, Sonnet 1회)] → [save gate] → [DB save] → [client response] → [dig deeper]
```

## 타임아웃 계층 (Vercel Fluid Compute)

플랫폼 300s = 라우트 `maxDuration = 300` > chat race 280s > **큐레이터 하드캡 240s**
> Sonnet 1차 90s / 보충 50s / 판정 30s / dossier 20s > Spotify 요청당 10s (+429 Retry-After 5s cap)
> Last.fm 5s > intent(Haiku) 8s. (2026-08-16 확장 — 예전 120/110/100/55/30. "시간은 오래 걸려도
매칭이 좋았으면"이라는 결정: 헤드룸 부족으로 보충·판정·압축 재시도가 잘리던 일을 없앤다.
SDK 백스톱은 120s.)

하드캡은 `Promise.race` + **AbortController**다: 캡이 발화하면 `llm_failed`를 반환하는
동시에 abort하고, signal이 Sonnet 호출·Spotify verify·보충까지 관통한다. 저장 직전의
save gate가 abort된 큐레이션의 DB 기록을 차단한다(응답으로는 에러를 봤는데 히스토리에
고아 큐레이션이 생기는 것 방지). `lib/curator.ts → runCuration`.

## 1. Intent classify (`lib/intent.ts`)

**입력**: `string` (사용자 자연어) · **출력**: `Intent` · **모델**: `claude-haiku-5-5` (tool use, strict)

의도는 2종뿐: `kinship_curate`(seed는 항상 `track_text`, + optional
`depth: 'mainstream'|'balanced'|'deep'` — 사용자가 **명시적으로** 깊이를 조향한
경우만, 추측 금지) | `small_talk`. 과거의 `library_filter`/`list_top`/auto seed는
로그인 제거와 함께 폐지. `size` 필드도 제거됨(downstream에서 읽은 적 없는 죽은
필드였다 — 곡 수는 kinship 스키마 floor + 검증 attrition이 결정).

**실패 모드**: tool 미호출/스키마 미스/예외/8초 로컬 타임아웃 → 전부 `small_talk` 폴백
(UI가 곡명을 알려달라고 안내). 재시도 없음.

## 2. Seed resolve (`lib/curator.ts → resolveSeed`)

**입력**:
```ts
type CurationSeedInput =
  | { type: 'track_text'; track_query: string
      artist_hint?: string; track_hint?: string } // 채팅 경로 (힌트는 경계 확실할 때만)
  | { type: 'track_id'; track_id: string }        // 디깅 체인 경로
```
**출력**: `ResolvedSeed` (trackId, artist, album, year, popularity, url들)

| seed type | 동작 |
|-----------|------|
| `track_text` | intent가 아티스트/제목 경계를 확신해 `artist_hint`/`track_hint`를 **둘 다** 준 경우 `track:"T" artist:"A"` 필드필터 검색을 1차 tier로(미스 시 free-text 폴백 — 오파싱 최악은 낭비 콜 1회). 이후 Spotify Search(limit 10) 후 `pickSeedCandidate`: ① 카라오케/트리뷰트/"made famous by"류 노이즈 후보 제외 ② 정규화 제목이 쿼리에 그대로 들어있는 후보 우선 ③ 그 안에서 **아티스트 근거가 쿼리에 있는 후보 우선**(아티스트 구문 포함, 또는 3자+ 토큰 2개 이상 전부 포함 — "tame impala elephant"가 더 유명한 타 아티스트의 "Elephant"로 새지 않게), popularity는 그 안의 타이브레이커 ④ 없으면 Spotify 랭킹 1위. 결과 없으면 `seed_not_found`. |
| `track_id` | `GET /v1/tracks/{id}` 재조회 (popularity 최신화). |

시드 트랙은 fetch 시 artists/tracks에 upsert. audio_features는 정책 변경으로 채우지 않는다.

## 3. Seed context + chain context + seed dossier (병렬, `lib/curator.ts`)

**출력**: `SeedContext` (`lib/kinship.ts` 타입이 원본)

- **시드 dossier** (2026-08-15~, `lib/dossier.ts`): Haiku 4.5 + Anthropic 서버측 web_search(≤3회)로
  시드의 코드/키(출처 있을 때만), 외부 사실 ≤4, 평론이 비교한 곡 ≤3을 모으고, 로마숫자·장치는
  `lib/harmony.ts`가 결정적으로 계산한다(키가 코드와 안 맞으면 상대조 → 첫 코드 추정, 추정이면
  장치를 "참고만"으로 표시). 15s 캡 + 백스톱 race, best-effort, `SEED_DOSSIER=0`이면 비활성. 결과는
  `ctx.dossier`(생성 콜용: 코드/장치·외부 사실·평론 비교곡·[SEED_DOSSIER_EXEMPLARS=1일 때만] 장치 대표곡)와
  `ctx.dossierJudge`(판정 콜용: 코드/장치·외부 사실만)와 `pipeline_stats.dossier`(사실 본문 `factTexts` 포함)로.
  없으면 프롬프트에 "진행 정보 없음 — 짐작하지 마라". 상세·근거·실측은 [seed-dossier.md](seed-dossier.md).
- **참조 곡/축** (`ctx.reference` / `ctx.focusDimension`): intent의 reference/focus_dimension. 참조 곡은
  kinship 후보 강제 포함(노출은 검증·판정 뒤), 축은 우선 축. 같은 문서 §③.

- `spotifyGenres`: 아티스트 단위.
- `lastfmTrackTags` / `lastfmArtistTags`: **가중치 포함 표기** `"shoegaze(100)"` —
  Last.fm count는 상대 가중치(top=100)라 Sonnet이 지배 신호와 꼬리 노이즈를 구분할 수 있다.
  실패/타임아웃 시 빈 배열로 진행.
- `audio`/`tonal`: 항상 `{}` (Spotify가 audio_features를 신규 앱에 비공개 전환).
  타입만 보존 — 정책 재오픈 시 복원 용이.
- `listenerProfile`: `librarySophistication`의 기본은 `'mixed'`(라이브러리 부재
  폴백)이나, **사용자가 명시 조향하면**(intent `depth`) mainstream/obscure로
  채워진다 — 명시 입력 신호라 정직한 폴백 원칙과 무충돌(CLAUDE.md 규약 10).
  `seedPopularity`만 시드 트랙에서 실측.
- `userNote?`: 사용자 채팅 원문(trim, ~200자 캡)이 조향 힌트로 프롬프트에
  들어간다 — "이 힌트가 시드·카테고리 구조·검증 규칙과 충돌하면 무시"가 명시된
  최하 우선순위 참고. 디깅은 query가 null이라 자연 생략, **캘리브레이션 실행
  (`[calibration]` 접두 쿼리)은 userNote 자체를 생략**(러너의 인공 문자열이
  조향 힌트로 오염되지 않게).
- `chainAxisHint?` (디깅 체인일 때만): 최근(≤3) 조상에서 2회 이상 쓰인
  link_dimensions 상위 3개("vocal_style(5), mood(3)") — "다른 축 우선, 단 현재
  시드의 최강 축이면 허용" 권고 1줄. 수락된 픽 기준(verify 탈락분 미포함).
- `chainAvoidArtists?` (디깅 체인일 때만): `collectChainContext`가 조상 큐레이션의
  추천/시드 아티스트 **ID**(사후 하드 드랍용)와 **이름**(프롬프트 사전 회피용)을 함께
  수집한다. 이름은 user message의 "추천 제외 아티스트" 섹션으로 들어가 Sonnet이
  애초에 슬롯을 낭비하지 않게 한다. 루트 시드 아티스트는 제외(체인 전체에서 계속
  등장 가능해야 함).
- `chainNarrative?` (디깅 체인일 때만): **직전 최대 2개** 조상의 "『시드명』 →
  lineage_notes 첫 문장(≤120자)". user message의 "디깅 체인 여정" 섹션으로 들어가
  연속 디깅에서 정조·방향이 그대로 반복되지 않게 하는 **참고 힌트** — 프롬프트가
  "현재 시드가 우선"을 명시한다. 항상 가장 가까운 조상 기준이라 체인이 3스텝
  이상이면 루트는 자연히 밀려난다(1-hop 체인에서는 부모=루트의 내러티브가 곧 직전
  스텝 — 의도된 동작). null/빈 lineage_notes는 스킵. system 프롬프트는 무변경이라
  ephemeral 캐시 프리픽스 유지, user message만 +100~200토큰.

### 3.5 kinship 후보 하드 룰 (2026-08-16, 사용자 요청 ①②)

- ① **장르 밖 최소 3곡**: kinship 후보 6~7곡 중 최소 3곡은 시드와 다른 장르에서(같은 장르 최대 2). 시드와 같은
  장르이면서 연도 차 10년 미만인 곡은 kinship 후보에 넣지 말고 peer로. 집행은 세 겹 — 생성 프롬프트(권고),
  판정 콜(같은 장르·같은 시대면 fit ≤5 하드 룰, 예외는 장르 안에서도 이례적인 비자명 원형뿐), **Phase B 감사**
  (장르 겹침 + 연도 차 <10 → weak_leap → 선별 후순위 + floor 제외 + 보충 요청, 결정적).
- ② **dossier 장치 후보 최소 2곡**: dossier에 화성 장치가 있으면(키 추정 "참고만" 제외) kinship 후보 중 최소 2곡은
  그 장치를 실제로 쓰는 곡이어야 하고 `progression`에 로마숫자 진행을 적는다(모르면 짐작으로 채우지 말고 아는
  만큼만). 관측: `kinshipPool.withProgression`(progression 적은 후보 수)·`kinshipPool.dossierDevice`.

### 3.6 카테고리 시간축 재분류 (2026-08-16, 집행)

verify 직후 Spotify 발매 연도(canonicalize 반영)로 카테고리 방향을 강제한다(`reclassifyByEra`): descendant인데
시드보다 2년 넘게 앞이면 → 10년 이내면 peer, 아니면 influence; influence인데 시드보다 2년 넘게 뒤면 → peer/descendant;
peer인데 |Δ|>10이면 → 방향대로 influence/descendant. 어느 연도든 모르면 손대지 않는다.
**최근 시드(올해·작년, `isRecentSeed`)**: 후속은 사실상 존재하기 어려우므로 descendant floor를 0으로 두고(생성·보충 모두),
user 메시지에 "확실한 후속이 없으면 비워라(2023~2024 곡을 후속으로 내면 peer로 옮긴다)"를 넣는다 — 2026-08-16 #253: 2026년
시드에 2023~2024 곡을 후속으로 내고 재분류가 전부 peer로 옮겨 보충 콜만 낭비했다. 계기: #239에서 2022년
시드(입춘)의 "후속"에 2017년 곡(offonoff "boy")이 그대로 나갔다 — 감사(`categoryTemporalAudit`)는 세기만 했지 막지
않았다. LLM의 원 카테고리는 `proposals[].category`, 옮긴 결과는 `proposals[].reclassifiedTo`, 건수는
`categoryTemporalAudit.reclassified`. 재분류는 floor·보충 계산 **앞**에서 일어나므로 옮겨서 빈 칸은 보충이 채운다.

## 4. Kinship LLM (`lib/kinship.ts`)

**입력**: `SeedContext` · **출력**: `KinshipResponse` (zod) · **모델**: `claude-sonnet-5`(2026-08-16 상향, 예전 `claude-sonnet-4-6`)
(tool use 강제, temperature 미지정(5세대 모델은 파라미터를 거부한다 — 4.6까지는 0.6), max_tokens **4400**(1차 하드캡 — 후보 풀 확대로 총 14~15곡; 보충은 2400; 절단 축소 재시도는 3000), 90s 로컬 타임아웃 + SDK signal +
수동 race 백스톱)

- **후보 풀 확대(2026-08-16)**: influence 3(≥2) / peer 3(≥2) / descendant 2(≥1) / kinship 6~7(≥4), 총 14~15(최소 9, 최대 17). 검증 뒤 판정 콜이 카테고리별 상위(3/3/2/3)만 노출한다(§6.5) — 회상 편향의 처방을 kinship에서 전 카테고리로 확장.
- **프롬프트 정리(2026-08-16)**: 13.6k → 10.0k 토큰(Sonnet 4.6 토크나이저 기준; Sonnet 5 기준 10.5k). 6절 구조(역할+원형 / 카테고리와 개수 / kinship 규칙 / 근거 규칙 / 표기와 검증 / 출력 필드)로 재배열, 같은 규칙을 여러 곳에서 말하던 중복(정조≠kinship 5회, fit 척도 2회, 검증 규칙 3회, sonic_link 길이 3종 숫자)을 한 곳으로, 죽은 내용(audio_features 참고, 변경 이력 표기, Creep 예시 하나, 기본 off 기능 언급) 삭제. 규칙 내용은 유지.
- **시스템 프롬프트는 `cache_control: ephemeral`로 캐시**(**~10.5k 토큰** 정적 — Sonnet 5 count_tokens 실측 2026-08-16; 캐시 write ≈ $0.026/콜(Sonnet 5 $2.5/M), read ≈ $0.002; TTL 5분).
  스키마 재시도·보충 콜·연속 디깅이 캐시를 히트한다. tools 블록도 캐시 프리픽스에 포함.
- zod floor: **influence≥2, peer≥2, descendant≥1, kinship 후보≥4**
  (`CATEGORY_FLOORS`/`KINSHIP_POOL_MIN` 상수 하나를 refine과 관용 파서가 공유, 총 9곡 최소, 프롬프트상 13곡 최대). floor 이력: 3/3/2/3 →
  2/2/2/3 → 2/2/1/2 (wall-clock 때문) → 2/2/1/**후보 4** (2026-08-15 kinship 풀,
  §6.5). kinship의 *노출* floor는 여전히 2이고 그건 보충 트리거(§7)가 본다.
- **원형(archetype) 우선** (2026-08-15~): Sonnet은 시드의 이름 붙일 수 있는 원형 2~4개(그루브 원형/보컬 발성
  모드/화성 장치/구조적 사건/텍스처)를 `seed_archetypes`로 먼저 명명하고, kinship 후보는 그중 하나를
  공유해야 한다(`shared_archetype`). 정조만 같은 곡은 kinship이 아니다. 일관형/여정형은 큐레이션 전체의
  결·배열에만. 근거·검증은 [archetype-bench.md](archetype-bench.md). `pipeline_stats.seedArchetypes`,
  `proposals[].sharedArchetype/archetypeJudge`로 관측.
- **kinship은 후보 풀로 낸다** (2026-08-15~): 최종 2~3곡이 아니라 **후보 6~7곡**을
  `fit`(0~10, 시드와의 실제 DNA 일치도, LLM 자기신고)과 함께. 모든 트랙에 `fit`이
  필수 필드지만 선별에 쓰이는 건 kinship뿐. 근거: 같은 프롬프트로 kinship 칸에 바로
  써넣게 하면 Portishead "Glory Box"류 대표곡이 시드와 무관하게 6/6 나왔지만, 후보를
  펼쳐 채점하게 하면 6/6 미채택(중위 fit) — 선택이 적합도가 아니라 프로토타입 우선으로
  일어난다는 실측(2026-08-15 실험, 메모리/세션 기록). 총 목표는 11~12곡(최대 13: influence 2,
  peer 2, descendant 1, kinship 후보 6~7), max_tokens 2400→**3400**(하드캡 — 16ms/tok 기준 55s 콜 캡과
  같은 자리; 실측 목표 ~2.2-2.6k out).
- `stop_reason === 'max_tokens'`면 명시적 에러("절단됨 — 곡 수를 줄여라", `truncated=true`)로 던진다.
  절단이 스키마 미스로 위장돼 원인 불명 재시도를 태우는 것 방지. **절단 축소 재시도**(2026-08-16):
  일반 재시도 창(63s)이 안 열려도 34s 이상 남아 있으면 max_tokens 2400 + "9~10곡·sonic_link 40~60자"
  메모로 한 번 더 부른다(dossier 뒤에는 일반 재시도 창이 사실상 안 열려 절단=llm_failed였던 경로).
- **floor 미달 + 재시도 헤드룸 없음 → 부분 응답으로 진행**(2026-08-16): 1차 응답이 파싱은 됐는데 카테고리 floor만
  못 채웠고(예: kinship 후보 3) 재시도 창(63s)이 안 열리면, kinship ≥2·다른 카테고리 합 ≥2·총 ≥5인 한 그 응답으로
  진행하고 보충 콜이 채운다(`KinshipLLMError.partial`). 예전엔 llm_failed로 죽어 45초짜리 정상 응답이 통째로
  버려졌다(ryo(supercell) "ワールドイズマイン" 실패). 스킵 로그에 미달 사유를 남긴다.
- 스키마 미스 시 재시도 1회(검증 메시지를 피드백으로) — 단 하드캡까지
  `RETRY_MIN_HEADROOM_MS`(55s+8s) 이상 남았을 때만, 그리고 abort 안 됐을 때만.

프롬프트 본문/설계 근거는 [kinship-prompt.md](kinship-prompt.md).

## 5. Spotify verify (`lib/spotify/catalog.ts → verifyTrack`)

**설계 원칙 (2026-08-16 개편)**: 검증기는 두 질문을 다른 무게로 심사한다.

1. **정체성** (artist + title): 이 곡이 실재하고 LLM이 뜻한 곡인가. **정확 일치**가 원칙이고 완화는 아래 결정적 규칙 몇 개뿐. 할루시네이션 노출 금지는 이 게이트가 지킨다.
2. **에디션** (album + year): 어떤 판을 틀 것인가. LLM의 앨범·연도 기억은 틀려도 곡의 정체성이 흔들리지 않으므로, 주장과 다르면 거절하지 않고 **에디션을 고른다**.

개편 근거(08-14~16 실측 168건, 탈락 480건 = 고유 182쌍): 탈락의 절반 이상이 "곡은 맞는데 앨범·연도 심사에서 떨어지는" 클래스였다. 1940~60년대 싱글(Hooker, Howlin' Wolf, Percy Mayfield…)·사후 컴필/OST 전용 곡(Aaliyah "Are You That Somebody", 竹内まりや "Plastic Love", Beatles "I'm Down")은 프롬프트가 요구하는 "첫 정규 앨범 + 오리지널 연도"로는 구조적으로 통과가 불가능했고, LLM이 앨범/연도만 틀린 곡(Pond, IU "Epilogue", Bad Religion "Infected"…)은 canonicalize 가드(±2년)가 좁아 못 살렸다. 회귀 픽스처(`scripts/fixtures/verify-cases.ts`, 96건)에서 개편 전 0/61 → 개편 후 62/62 통과, 오수락 0/20.

**입력 (per track)**: `{ artist, track, album, year }` · **출력**: `VerifyResult`

```ts
type VerifyResult =
  | { ok: true; track: VerifiedTrack
      canonicalized?: 'album' | 'year'   // 표기 보정 수락(하위 호환 카운터)
      relaxed?: RelaxKind[] }            // 어떤 완화 게이트로 통과했나 (없으면 전부 정확 일치)
  | { ok: false
      reason: 'not_found' | 'title_mismatch' | 'album_mismatch' | 'year_mismatch'
      nearest?: { artist?: string; track?: string; album: string; year: number | null } }
// RelaxKind = artist_contains | artist_entity | title_subtitle | title_spelling
//           | year_grace | edition | edition_comp
```

### 5.1 정체성 게이트

**artist** — 주장 표기의 변형 셋(① 원형 ② `feat./featuring` 꼬리 제거 ③ 병기 괄호 스플릿 "조이 (Joy)" ④ 접속 꼬리 제거 "Elvis Costello & The Attractions"→"Elvis Costello"(남는 쪽 2토큰 이상일 때만) ⑤ 공백 접합 "Lim Chang-jung"↔"Lim Changjung", 양방향)을 만들어 후보의 **크레딧 전체** 중 하나와 정확 일치(콜라보의 2번째 크레딧 허용, `&`↔and 변형쌍 병행). 그 위의 완화 두 가지:
- `artist_contains` — **strong**: 주장이 크레딧의 머리이고 접속어/밴드 접미가 뒤따르거나("Elvis Costello" ⊂ "Elvis Costello & The Attractions", "Ty Segall" ⊂ "Ty Segall Band") " / "로 나뉜 부분 하나와 일치("ODD EYE CIRCLE" ⊂ "LOOΠΔ / ODD EYE CIRCLE"). **weak**: 그 밖의 포함(주장이 크레딧 중간·끝 "DJ Buddy Holly", 역포함 "Jimi Hendrix" ⊂ "The Jimi Hendrix Experience") — weak는 **LLM이 댄 album까지 일치할 때만** 정체성으로 인정하고 에디션 선택엔 쓰지 않는다(피처링 커버·"DJ X"가 원곡 대신 뜨는 문 차단). 단일 토큰 주장은 포함 매치를 하지 않는다("Prince" ⊂ "Prince Royce").
- `artist_entity` — 문자열로 못 맞췄을 때(not_found) Spotify **아티스트 검색**(`type=artist`, 상위 5)으로 주장을 엔티티 ID로 풀고 크레딧 ID로 일치. 로마자 표기 클래스의 정답 경로("이소라"→Lee Sora, "새소년"→SE SO NEON, "The Descendents"→Descendents). 채택 규칙: 이름이 위 정확/strong 포함 규칙으로 맞는 엔티티 전부 + (비라틴 문자 2자 이상 주장이면) 1위(팔로워 ≥300). 실패 뒤에만 1콜, 프로세스 캐시. 엉뚱한 엔티티가 잡혀도 제목 게이트가 남아 있어 "같은 제목의 곡을 가진 엉뚱한 아티스트"일 때만 위양성이 된다.

**title** — 양쪽에서 동일 녹음의 꼬리 부제("- Remastered 2009", "(Mono Version)", "- Bowie Mix")만 벗기고 normalize 후 **정확 일치**. live/demo/acoustic/remix/broadcast/cover/re-recorded/Taylor's Version 같은 **다른 녹음(VARIANT) 표기는 절대 벗기지 않는다**("Creep - Live" ≠ "Creep"). 느슨한 contains 금지("Run"↔"Run Away"). 완화 두 가지:
- `title_subtitle` — **한쪽에만** 붙은 괄호/콜론 부제를 뗀 기본형과 다른 쪽 전체형이 같으면 같은 곡("Breathe" = "Breathe (In the Air)", "Gloria" = "Gloria: In Excelsis Deo", "Close to You" = "(They Long To Be) Close To You"). 기본형끼리는 비교하지 않는다("Song (Part 1)"과 "Song (Part 2)"가 "song"으로 만나면 안 되므로). 다른 트랙/녹음을 뜻하는 부제(reprise·intro·part·live·remix·arr.·숫자·로마숫자·" / " 메들리)는 떼지 않는다.
- `title_spelling` — in'/ing 접미 접기("Thinkin Bout You" = "Thinking Bout You", "Smokestack Lightnin'" = "Smokestack Lightning"), 어근 4자 이상에서만. 편집거리류 퍼지 매칭은 안 쓴다.

### 5.2 에디션 선택 (`chooseEdition`)

정체성이 통과한 후보 중 주장 album/year와 다른 것들은 전 tier에 걸쳐 모아두고, 정확 일치 후보가 하나도 없을 때 다음 순서로 하나를 고른다:
- **(a) album 일치·연도만 다름** → 수락 (`year_grace`, `canonicalized: 'year'`). 표시 연도: 컴필/리이슈 앨범이거나 후보가 주장보다 10년 이상 늦으면 **주장(오리지널) 연도**, 아니면 후보 연도(LLM 연도 오기로 본다). Novo Amor "Anchor" 2013→2017(후보), Woody Guthrie "Dust Bowl Ballads" 1940→1940(주장).
- **(b) 그 밖의 에디션** → 1st 크레딧·비라이브·비정크 후보만 놓고 **정확 일치 후보 우선 → Spotify popularity → album 타입(album>single>기타) → |Δ|** 순으로 하나(`edition`, 컴필/리이슈면 `edition_comp`; `canonicalized: 'album'`). 인기를 앞세우는 이유: 같은 제목의 여러 판 중 사람들이 실제로 트는 판이 그 곡의 정본에 가장 가깝고, 무명 아카펠라 편곡·그레이 컴필("Essential Classics, Vol. 745")이 정규판을 이기지 못하게 하기 위해서다. 컴필은 주장 연도 ≤ 후보 연도+2일 때만(더 이른 컴필은 다른 곡). 표시 연도 규칙은 (a)와 같다.
- 제외: 2nd 크레딧 콜라보, weak 포함 일치, 라이브/방송/카라오케/트리뷰트/커버/편곡/연도범위 아카이브 앨범(`LIVEISH_ALBUM_RE`), 정크 컴필(`JUNK_ALBUM_RE`).
- 잔여 위험: 제목이 같은 **재녹음**(같은 아티스트, 다른 시기: Jaurim 25주년판, Nell 2026 재발매)이 정규판 대신 뜨는 것. `pipeline_stats.verify.relaxed`로 세고 문제 클래스가 보이면 조인다.
- **표시 연도 영속**: 즉시 응답은 `VerifiedTrack.year`(표시 연도)를 쓰지만 `tracks.album_release_date`는 그 판의 발매일이라, 상세 페이지가 같은 연도를 보이도록 `curation_tracks.display_year`에 저장한다(2026-08-16 #251에서 MJ Cole "Sincere"가 2026 리마스터 컴필 날짜로 보이던 문제, 마이그레이션 0005). 시간축 재분류·leap 감사도 표시 연도 기준.
- 정확 통과 후보가 한 페이지에 여럿이면 대시 꼬리(" - Radio Edit") 없는 제목 → 인기 순으로 고른다(Spotify 순서상 에디트/싱글판이 앨범판보다 먼저 오는 일이 잦다).

예전의 "보수적 canonicalize"(album ±2년·duration 클러스터 / year 이른 방향 Δ≤6)는 이 절차에 흡수됐다. `canonicalized{album,year}` 카운터는 의미를 유지한 채 계속 기록된다(리포트가 raw 통과율과 분리 표기).

### 5.3 계층 검색 (후보 조회, 각 limit 25)

1. `track:"X" artist:"Y"` 필드 필터 쿼리(따옴표 새니타이즈).
2. 1차가 `not_found`/`title_mismatch`일 때만 비필터 `"X Y"` 1회. album/year 단계까지 갔으면 같은 결과라 건너뛴다.
3. **rescue**: 최종 실패가 `album_mismatch`면 `track+artist+album` 3중 필드 필터 1콜(컴필이 검색 상위를 점령한 패턴에서 정규판 구제).
4. **entity**: 최종 실패가 `not_found`면 아티스트 엔티티 해석 → 이미 받은 페이지를 ID 기준으로 재판정(추가 콜 0) → 그 엔티티의 후보가 하나도 없었으면 정식 이름으로 `track:"X" artist:"<entity>"` 1회.
5. 그래도 정확 일치가 없으면 §5.2 에디션 선택.

각 tier는 잔여 시간(deadlineMs, tier당 12s 여유)이 있을 때만 돈다. 탈락 시 `reason`과 최근접 후보의 정규 artist/title/album/year를 돌려준다(not_found일 땐 같은 제목의 다른-크레딧 최고 후보가 수리 힌트) → 보충 프롬프트 재료. **인프라 실패(429/5xx/타임아웃)는 throw** — 호출자가 "곡이 없다"와 구분한다.

**대체 표기 재검증**: LLM이 `artist_alt`/`track_alt`를 주면 1차 표기가 not_found/title_mismatch일 때 (artist_alt, track) → (artist, track_alt) → (artist_alt, track_alt) 순으로 최대 3회 더 찾는다(헤드룸 15s 미만이면 중단). 엔티티 게이트가 로마자 아티스트는 대부분 흡수하지만, **영문 제목**("파도"→"The Wave", "범 내려온다"→"Tiger is Coming")은 여전히 track_alt 또는 보충 콜의 아티스트 곡 목록(§7)으로만 잡힌다.

**계측**: `pipeline_stats.verify.relaxed{artist_contains, artist_entity, title_subtitle, title_spelling, year_grace, edition, edition_comp}`(verified에 포함, 한 곡이 여러 게이트를 거치면 각각 +1) + 서버 로그 `[verify] relaxed(...)` 한 줄. 리포트(`report-pipeline-stats.ts`)가 합산 표기.

**회귀 픽스처**: `pnpm tsx scripts/verify-regress.ts` — `scripts/fixtures/verify-cases.ts`(실패 기록에서 라벨링한 96건: pass 62 / fail 20 / either 14)를 dryRun으로 돌려 MISS·FALSE ACCEPT를 센다. Spotify 검색만 쓰므로 비용 0, DB 쓰기 0. 검증 규칙을 고치면 먼저 돌린다(오수락이 1이라도 나오면 exit 1).

normalize는 [glossary.md](glossary.md).

## 6. Verify 배치 + dedupe/다양성 (`lib/curator.ts → verifyBatch`)

- **동시성 4**로 제한한 풀에서 검증(과거 `Promise.all` 일괄 발사가 429 버스트 유발).
- **인프라 실패는 2초 백오프 후 그 트랙만 1회 재검증**, 그래도 실패면
  `droppedByInfra`로 별도 집계. 절대 "LLM 할루시네이션 드랍"과 섞지 않는다.
- dedupe 드랍: 시드 자신, 이번 큐레이션에서 이미 수락된 곡, LLM 중복 제안,
  (디깅 체인이면) 체인 상위 아티스트. **라이브러리 중복 제외는 폐지** (라이브러리 없음).
- 다양성 캡: 카테고리 내 같은 아티스트 1곡, 큐레이션 전체 2곡.
- 상태(`FilterState`)는 1차/보충 패스가 공유 — 보충이 1차 수락분과 중복될 수 없다.
- **제안 전수 기록**: verifyBatch는 제안마다 처리 결과(`ProposalOutcome`: shown /
  surplus / verify_failed(reason) / duplicate / diversity / infra)를 만들어
  `pipeline_stats.proposals`(40캡)로 영속한다. failSamples(12캡)만으론 수락분과
  중복/다양성 드랍의 곡명이 안 남아 "제안 자체가 있었나"를 코드 정독으로 답해야
  했던 공백(2026-08-15 조사)을 메운다.

## 6.5. Kinship 풀 선별 (`lib/curator.ts → selectKinshipByFit` + `lib/kinshipJudge.ts`)

**전 카테고리 판정(2026-08-16)**: 같은 판정 콜에 influence/peer/descendant 후보도 카테고리별로 묶어 넣고 **계보 적합도**
루브릭(직접 계보 사실 > 같은 원형·장르 근접 + 시대 방향 일치 > 정조 인상; 시대 방향이 틀리면 ≤3; 유명세는 점수 아님)으로
채점받는다. `selectLineageByJudge`가 판정 fit(known만) → 생성 fit 순으로 카테고리 상한(influence 3 / peer 3 / descendant 2)까지
노출하고 나머지는 surplus, 판정 fit ≤3은 floor(2/2/1)를 지키는 한 숨긴다. 재귀속(B1)된 kinship 픽은 새 칸에서 같이 경쟁한다.
관측: `pipeline_stats.lineagePool`(카테고리별 verified/shown/surplus/fitJudge*), `proposals[].fitJudge`(이제 전 카테고리).

verify·(보충)까지 끝난 accepted 후보가 **2곡 이상**이면(2026-08-16부터 — 예전엔 kinship이 노출 상한 3을 초과할 때만
돌아 정확히 3곡이면 회상 순서 그대로 나갔다) **판정 콜**(`judgeKinshipFit`: **Opus 5**(2026-08-16 상향, 예전 Sonnet 4.6), temperature 0,
짧은 평가용 시스템 프롬프트(JUDGE_SYSTEM), 입력은 시드 컨텍스트 + 시드 원형(seed_archetypes, "다른 모델의
가설"로 명시 — 판정이 먼저 스스로 공유점을 찾고 가설과 대조) + **판정용 dossier**(코드/장치·외부 사실만,
평론 비교곡·장치 대표곡 제외) + 후보의 artist/track/album/year(순서는 id 해시로 **셔플**) — 생성 콜의
sonic_link는 일부러 안 준다, 60s 캡 + 백스톱 race, max_tokens 2000)로 후보별 fit(0~10, 기준 = 원형 공유)·
known·archetype(공유 원형 이름 **전부**, " / " 구분)·shared_count(공유 원형 개수)를 다시 받는다. **공유 원형이 많을수록
높은 fit**(1개 6~7, 2개 8~9, 3개 이상 9~10, 없으면 ≤5; 장르-정의적 특징은 세지 않음 — 2026-08-16 "조건을 더 많이
만족하는 곡이 좋다"). 판정을 돌려받은 후보가 60% 미만이면 판정 전체를 폐기한다.
그다음 ① Phase B weak_leap 아님 ② **판정 fit 내림차순**(known=false·미판정 곡은 생성 fit으로 *대체*하지
않고 판정된 곡 뒤의 별도 티어) ②′ 판정 fit 동점이면 **공유 원형 개수** 많은 쪽 ③ `kinship_rank` 오름차순 ④ 생성 fit
내림차순으로 정렬해 상위 3만 노출하고
나머지는 **surplus**로 뺀다(저장·응답 모두 제외, `proposals`에는 status=surplus — 수락(shown)이었던 제안만
뒤집는다). "blind"의 실제 범위는 여기까지다: 같은 모델이라 모델 고유의 회상 편향은 공유하며, 이 콜이 제거하는
건 생성 순서 편향이다(2026-08-16 교차검증 결론 — 좁은 가치는 실증, 전반 품질 향상은 사람 평가 전까지 미검증).

왜 판정 콜이 필요한가(2026-08-15 실측): 생성 콜 안에서 매기게 한 fit·kinship_rank는
회상 순서와 거의 일치했다(rank 1,2,3 ≈ 떠오른 순서 1,2,3; 6콜 중 4콜에서 Portishead가
rank≤3). "먼저 떠오른 대표곡"이 그대로 1위가 되는 구멍은 생성 콜 안에서는 안 닫힌다.
같은 모델이라도 평가 모드에서는 변별력이 생겼다 — 판정 fit은 3~9로 갈렸고, 생성 rank 1이
판정 5(R.E.M. "Nightswimming": 피아노 발라드라 리프·그루브 없음)로 내려가는 식의 역전이
잦았다. 판정 도입 후 같은 6콜 표본에서 Portishead 노출 6/6(현행) → 4/6(rank 선별) →
**1/6**(판정 선별, 그것도 판정 6점 동점 3위). LEAP_PHASE_B=1로 weak_leap 판정된 픽은
잉여가 있으면 뒤로 밀린다(약도약을 보충 콜로 메우기 전에 풀 안에서 먼저 대체).
노출 kinship은 선별 순으로 저장되므로 `position 0`이 1위다.

- 판정은 best-effort: 헤드룸(하드캡까지 20s) 부족·abort·타임아웃·스키마 미스·커버리지 미달이면
  `kinshipPool.judge.status`만 남기고 rank/fit로 폴백. 후보가 2곡 미만이면 콜 자체를 안 하고
  `judge.status='not_needed'`를 기록한다. `KINSHIP_JUDGE=0`(벤치 A/B 전용)이면 `disabled`. 비용: 콜 1회 ≈ 7~12s, ~600 out tok.
- known=false(판정이 그 곡을 모른다)면 그 곡은 판정된 곡 뒤 티어로 간다(생성 fit로 대체하지
  않는다 — 척도가 달라 "모르는 곡일수록 위로" 가는 역인센티브 방지). 딥컷을 "몰라서 낮게" 매기지도
  않는다. DB 실측(2026-08-16): 판정 240곡 중 known=false 0건 — 판정이 이 탈출구를 안 쓴다는 것 자체가
  관측 대상.

- 보충 deficit 판단은 선별 **이전**의 accepted 기준 — 풀이 노출 floor(2) 아래로
  떨어졌을 때만 kinship 보충이 나간다. 후보 6~7 중 2개 미만이 살아남는 경우는 드물어
  kinship 보충 발동률이 내려가야 정상(캘리브레이션 리포트 `supplement` 절에서 확인).
- 관측: `pipeline_stats.kinshipPool = { proposed, verified, shown, surplus, fitShown[],
  fitSurplus[], judge?: { status(ok|not_needed|skipped|timeout|failed), ms, coverage?, fitJudgeShown[], fitJudgeSurplus[] } }` +
  `proposals[].rank`/`fitJudge`/`archetypeJudge`/`sharedCountJudge`(회상 순서=배열 순서·생성 fit·판정 fit·공유 원형 수를 나란히 두면
  "먼저 떠오른 곡이 그대로 1위였는가, 판정이 그걸 뒤집었는가"가 곡 단위로 보인다). 리포트는 노출 fit 평균 vs 잉여 fit 평균을 찍는다 — 차이가 1 미만이면
  fit이 변별력 없는 자기신고(전부 8~9)라는 경고.
- 왜 3인가: "강한 픽 몇 곡이 길고 약한 목록보다 낫다"는 제품 판단과, kinship이 핵심
  카테고리라 2로 잘라 발견의 폭을 좁히지 않으려는 절충. 값은 상수 하나.
- 하지 않는 것: 큐레이션 간 이력 기반 회피/배제. 같은 곡이 다른 큐레이션에 또 나오는
  것 자체는 문제가 아니라는 제품 판단(2026-08-15) — 문제는 "적합도가 아니라 먼저
  떠올라서 뽑히는 것"이고, 그건 선별 절차로 푼다.

## 7. 보충 (verify-gap supplement, `lib/curator.ts → verifyAndFilter` + `lib/kinship.ts → supplementKinship`)

verify 후 카테고리가 floor **미만**이면(비어있을 때만이 아니라) Sonnet 보충 1회:

- 트리거 대상: influence(→2), descendant(→1), kinship(→2), **peer(→1, 0일 때만 — 2026-08-16**: 입춘
  #216/#237이 peer 0으로 나갔다). peer가 1로 얇은 것만으론 왕복하지 않되, 핵심 카테고리가 이미 보충을
  발동시키면 **peer 결핍(→2)도 같은 콜에 piggyback**한다(왕복 추가 0). peer가 그래도 0이면 UI는 그
  카테고리를 렌더하지 않는다.
- **총 요청량 상한 5곡**(2026-08-16): 8곡(3+2+3)을 요청하면 보충 응답이 max_tokens에 절단돼 빈손으로
  끝났다(#205/#215/#221/#226/#235 — outcome=failed, added 0, 25~26s 소모). 곡당 출력이 fit/rank/progression/
  원형까지 ~250tok라 8곡은 1,600~1,800에 안 들어간다. 우선순위(kinship > influence > descendant > peer)로
  결핍부터 채우고 남는 자리에 여유분 1. 보충 sonic_link는 40~60자로 짧게. max_tokens 1600→**1800**(16ms/tok
  기준 ≈29s, 30s 콜 캡과 같은 자리).
- 하드캡까지 38s(`SUPPLEMENT_MIN_HEADROOM_MS`) 미만 남았으면 건너뛰고 1차 결과로 출하.
- **과잉 요청**: 보충분도 verify에서 깎이므로 실제 요청량은 결핍+1(카테고리당
  상한 3). floor/게이트 판단은 원 결핍 기준이고, stats에는 `deficits`(원 결핍)와
  `requested`(요청량)를 **분리 저장** — 안 나누면 결핍 규모 분석이 부푼다.
- **outcome 계측**: 보충 콜의 결말을 `supplement.outcome`
  (ok/filtered_empty/schema_miss/timeout/failed) + `rawReturned`로 영속 —
  2차 배치 #43(29.8s 소모 후 빈 반환)의 원인이 구분 불가했던 공백을 메움.
  timeout 분류는 메시지 휴리스틱(abort/exceeded).
- 보충 프롬프트에는 ① 부족 카테고리와 수량 ② 1차 제안 전체(반복 금지)
  ③ **1차 탈락 곡 + 사유 + Spotify 최근접 title/album/year** — artist/track/
  album/year 표기만 고쳐 다시 내는 것을 명시적으로 허용(같은 실수 반복 방지).
  인프라 실패분은 LLM 잘못이 아니므로 피드백에 넣지 않는다. ④ (LEAP_PHASE_B=1)
  **weak_leap 판정 픽 목록** — "동시대·동장르에 머물지 말고 강을 건너는 픽으로"
  피드백 (§7.5). ⑤ **실패 아티스트의 실제 Spotify 곡 목록** (2026-08-16,
  `lib/spotify/catalog.ts → fetchArtistCatalog`, `lib/curator.ts → attachArtistCatalogs`):
  not_found/title_mismatch로 떨어진 곡의 아티스트별로 `artist:"X"` 검색 1회(엔티티 해석
  캐시 공유)로 인기순 상위 30곡(제목·앨범·연도, 라이브/노이즈 제외)을 탈락 사유 아래에
  붙이고 "의도한 곡이 목록에 있으면 그 표기 그대로, 없으면 다른 곡으로"를 지시한다.
  "Lucid"→"Lucid Dream", "파도"→"The Wave", "범 내려온다"→"Tiger is Coming" 같은
  제목 오기·영문 제목을 LLM이 실제 목록에서 고르게 하는 장치. 아티스트 ≤6, 병렬,
  하드캡 20s 미만이면 생략. 유료 호출 아님(토큰 아티스트당 ~300 입력).
- best-effort: 타임아웃(30s)/스키마 미스/abort 시 빈 결과로 1차분만 출하. 절대 throw 안 함.
- 반환 트랙은 같은 `FilterState`로 재검증·재필터.

## 7.5. Kinship-leap 감사 (Phase A: log-only, `lib/leap.ts`)

kinship 픽이 실제로 "시대나 장르의 강을 건넜는지"를 메타데이터로 감사한다.
**판정 규칙 (4값)**: 시대 근접(|Δyear| < 10) AND 장르 근접(시드 어휘와 후보 어휘의
비-generic 구문 중첩 ≥1)이면 —
- 그 픽의 `link_dimensions`가 비어있지 않고 **전부 ⊆ {groove, texture}** →
  `exception_nonobvious` (프롬프트가 공인한 비자명 축 예외형)
- 아니면(자명 축이 하나라도 섞임) → `weak_leap`

둘 다 아니면 `leap_ok`, 연도/장르 정보가 비면 `unknown`(판정 안 함). dims는 LLM
자기신고라 gaming 가능성이 있어 verdicts에 dims 원본 + `hasObviousAxis`를 같이
저장해 분포로 검증한다. structure는 예외 축에서 **보류**(외부 증거형 quiet/loud
케이스가 있으나, 열면 동시대 약도약도 빠져나감 — Phase A 데이터로 판단).

데이터: 시드 어휘는 기확보(spotifyGenres ∪ Last.fm 태그), 후보는 아티스트 배치
1콜(`getArtistsBatch`) + 픽별 Last.fm 태그(6h 캐시). 전체를 5s race + 8s 헤드룸
게이트로 감싸고, 실패는 삼킨다(감사 때문에 큐레이션이 죽지 않는다).

**Phase A에서는 로그(`[leap] …`)와 `pipeline_stats.leap` 저장만 하고 카테고리를
바꾸지 않는다.** 결과는 `{ status: 'ok'|'timeout'|'failed'|'skipped', verdicts }`로
영속화 — 타임아웃/스킵도 기록해 증거가 조용히 사라지지 않는다. 캘리브레이션 카나리아:
- `weak_leap`으로 잡혀야 함: NewJeans "Attention" ↔ 동시대 R&B (Jorja Smith 류,
  dims에 mood/vocal_style 예상)
- `exception_nonobvious`로 분리돼야 함: The Doors "L.A. Woman" ↔ ZZ Top
  "La Grange" (Δ2y·동장르권이지만 dims=[groove, texture] — 4값 도입으로 기존
  "규칙이 예외형을 오탐" 모순 해소)
- **1차 배치(n=8) 실측 주의**: 두 카나리아 모두 "미끼 미출현" — NewJeans는
  Sonnet이 Sade Δ30y·Portishead Δ28y로 제대로 도약했고(weak 미끼 없음, 프롬프트
  강화 효과), La Grange류는 **kinship이 아니라 peer 칸으로 배치**됐다(프롬프트의
  예외형 주석이 그렇게 조향). 감사는 kinship만 보므로 **exception_nonobvious
  경로는 예외형 픽이 실제로 kinship에 들어올 때만 검증 가능** — 이 경로는
  "미검증"으로 남아 있고, weak_leap 판정(1차 배치 6/17, 전부 규칙상 정당)이
  현재 유일하게 검증된 경로다.

**2026-08-16부터 Phase B(B0)는 기본 on**(`LEAP_PHASE_B=0`으로만 끈다) — "같은 장르·같은 시대 후보는
kinship이 아니다"를 프롬프트 권고가 아니라 장르 겹침(Spotify 아티스트 장르·Last.fm 태그, generic 제외)
+ 연도 차 10년 미만으로 **결정적으로 집행**하기 위해(사용자 요청). B0는 floor 제외+선별 후순위+보충
(아래 참조)이고, peer 재분류는 B1 후보로 보류. 감사 재료가 없어 unknown이면 집행하지 않는다.

**집계 리포트**: `pnpm tsx scripts/report-pipeline-stats.ts [--since=YYYY-MM-DD]
[--calibration-only|--exclude-calibration]` — v:1 행만 정식 집계(미래 v/파손 행은
카운트만), 루트 vs 체인 분리, 모든 수치에 n 병기, **총소요 p50/p95 + verify 내부
분해(verifyFirst/supplementSonnet/supplementVerify) + 탈락 표본(failSamples,
행당 12캡 — 사유 카운트만으론 못 하는 인과 분석용)**, Phase B 게이트(leap-ok
큐레이션 ≥30 또는 판정 ≥100) 판정 출력. read-only. `--since`는 프롬프트 변경의
도입 전/후 비교용, calibration 필터는 능동 수집 표본과 유기 표본의 분리용
(프로덕션 수동 배치는 마커가 없으므로 `--since`로 자른다).

**카테고리 시간축 감사 (2026-08-16부터 §3.6 재분류가 먼저 집행하고, 이 감사는 잔여 확인용 — 정상이면 0)**: 최종 recs에서 influence가 시드보다 뒤(+2 초과)
/ descendant가 앞(-2 미만) / peer |Δ|>10을 카운트해 `[audit]` 로그 +
`pipeline_stats.categoryTemporalAudit`에 저장. 집행 없음 — canonicalize된 연도
기준이라 원발매연도 오차가 남는 **품질 신호**다 (leap Phase A 패턴).

**데이터 게이트 대기 목록 (P3 — 캘리브레이션 결과로 채택 판정)**:
- ~~1차 콜 overshoot(총 9-10곡 명시)~~ → **실험 채택됨 (2026-07-03)**: 1차
  프로덕션 배치(n=8)에서 보충 발동률 87.5%(기준 >15%의 5.8배)로 발동률 조건
  압도. p95 여유 조건은 경계(총 p95 63.8s → 하드캡 잔여 36.2s < 보충 헤드룸
  38s)라 "게이트 통과 선언"이 아니라 **실험 프레임**: 프롬프트 9~10곡 목표 +
  max_tokens 2400 적용 후, 같은 방식의 프로덕션 배치로 전/후 비교(보충
  발동률·added·총 p50/p95). #34류(1차 재시도가 예산 잠식 → headroom 스킵)는
  overshoot가 못 고치는 클래스임을 명시.
- artist containment tier: `canonicalized:'artist'` 계측 동반 없이 채택 금지.
- 시드 컨텍스트 보강(wiki/label): 러너의 wiki 커버리지 실측 후. label은 Spotify
  획득 경로 확인 선행.
- 체인 시대/장르 힌트, B0 보충 kinship 2차 감사: 각 표본 후 판단.
- (최하위) lineage_notes/sonic_link 품질 감사: 평가 rubric·비용 불명 — 기록만.

**캘리브레이션 러너**: `pnpm tsx scripts/calibrate-pipeline.ts --yes [--chain]` —
단일 사용자 앱은 유기 트래픽으로 게이트에 못 가므로, 카논 5 + 카나리아
(NewJeans/L.A. Woman) + 한글 로마자 케이스(아이유) 시드로 실큐레이션을 순차
실행해 표본을 능동 축적. query에 `[calibration]` 마커를 저장하되 프롬프트/
userNote에는 아예 넣지 않는다(인공 문자열 오염 방지).
⚠ 실비용 발생 — `--yes` 없이는 계획만 출력. 부수 실측: wiki 커버리지(#5 채택
판단), canonicalize 발동률.

**Phase B(B0) — 기본 on(`LEAP_PHASE_B=0`이면 off)**: 감사가 1차 verify 직후로 이동,
`weak_leap` 픽을 **kinship floor 계산에서 제외하고 선별(§6.5)에서 뒤로 민다**(카테고리 무변경·픽 유지 —
비파괴. peer 재분류는 B1로 보류) → 보충이 "강을 건너는" 픽을 추가. ok verdicts만
집행 근거(timeout/skip이면 제외 없음), 헤드룸 게이트 13s(감사 5s + 슬랙 8s — 예전 43s는 보충 헤드룸까지
합산해 Sonnet이 조금만 늦어도 감사가 빠졌다; 보충은 자기 게이트를 따로 본다).
알려진 트레이드오프: ① 보충 추가 kinship 픽은 미감사
(`pipeline_stats.phaseB.supplementAudited=false`로 기록), ② weak 픽이 kinship
라벨로 계속 노출되는 희석(리포트의 weakExcluded로 관측), ③ 총곡수 캡 없음 —
B0의 추가분은 kinship floor(2)로 유계. 카나리아(NewJeans↔동시대 R&B가 weak_leap / L.A. Woman↔La Grange가
exception_nonobvious)는 2026-08-15 1차 배치에서 weak_leap 6/17 전부 규칙상 정당으로 확인됐고, 2026-08-16
사용자 요청으로 켰다 — 리포트의 weakExcluded·leap 분포로 계속 관측한다.

## 8. Save gate + DB save (`lib/curator.ts → saveCuration`)

저장 직전 `signal.aborted`면 저장을 건너뛰고 `llm_failed` 반환(고아 큐레이션 방지).
정상 경로는 트랜잭션:

```sql
INSERT INTO curations (user_id, query, seed_track_id, parent_curation_id, lineage_notes, pipeline_stats) RETURNING id;
INSERT INTO curation_tracks (curation_id, track_id, category, sonic_link, link_dimensions, position) VALUES ...;
```

`user_id`는 항상 `LOCAL_USER`. position은 카테고리 내 수락 순서(kinship만 fit 내림차순 — §6.5). `pipeline_stats`는
verify 사유별/카테고리별 집계 + 보충 결과 + leap verdicts + 제안 전수(proposals) + kinship 풀 요약(kinshipPool) + 타이밍
(`lib/pipelineStats.ts`의 `PipelineStatsV1`, [data-model.md](data-model.md) 참조) —
API 응답에는 나가지 않는 DB 전용 관측 데이터.

## 9. Client response

`CurateOk` (lib/curator.ts가 원본, [api-contracts.md](api-contracts.md) 참조):
categories 4종 + `lineage_notes` + stats.

```ts
stats: {
  proposedByLLM: number        // 1차+보충 제안 총수
  verifiedOnSpotify: number    // 매치 규칙 통과 수
  droppedAsDuplicate: number   // 시드/중복/체인 드랍
  droppedByDiversity: number   // 아티스트 다양성 캡 드랍
  droppedByInfra: number       // Spotify 인프라 실패(재시도 후에도) — 미스매치와 별도
}
```

## 10. 분기: Dig deeper

추천 카드의 디깅 버튼 → `POST /api/curate { seed: { type: 'track_id', ... }, parent_curation_id }`
→ 파이프라인 처음부터. 체인 컨텍스트(3절)가 상위 아티스트를 프롬프트+필터 양쪽에서
제외한다. **플레이리스트 저장은 로그인 제거와 함께 폐지** ([auth-flow.md](auth-flow.md)).

## 비용 (실측: `pipeline_stats.usage`, 2026-08-16~)

각 LLM 콜의 usage(input/cacheRead/cacheWrite/output 토큰, dossier의 검색 수)를 `lib/usage.ts` 원장에 모아
`pipeline_stats.usage`로 남기고 공시 단가(Sonnet 5 $2/$10·캐시 write $2.5·read $0.20, Opus 5 $5/$25, Sonnet 4.6 $3/$15, Haiku 4.5 $1/$5,
웹검색 $10/1k, 모두 1M 토큰당)로 `estUsd`를 추정한다(intent 콜은 제외, 청구서가 진실). 리포트
(`scripts/report-pipeline-stats.ts`)가 평균/p50/p95와 단계별 평균을 찍는다. 시스템 프롬프트는 ~11.5k 토큰이라
5분 캐시가 식은 단건 사용은 캐시 write ≈ $0.043가 붙는다. 실측 표는 [archetype-bench.md](archetype-bench.md)
반복 측정 절.

## 지연 예상 (실측 기준)

건강한 큐레이션 45-80s. 시드 dossier +7~14s(Sonnet 앞, 캐시 히트면 0), 지배 항은 Sonnet 1차(55s 캡,
kinship 풀 도입으로 출력이 ~2.1-2.8k tok, 실측 33-45s)이고, verify는 동시성 4 기준 ~13곡에 2-4s,
kinship 판정 콜 +7-12s(후보 ≥2면), 보충 발동 시 +30s 캡. 캘리브레이션 41건 실측(2026-08-16 DB): 총 p50 75s,
Sonnet 1차 p50 44s, dossier 평균 8.5s, 판정 평균 9.5s, 보충 발동 56%(대부분 influence 결손). e2e 실측(2026-08-15): #81 58s
(dossier 없음), #83 50.5s(dossier 6.7s 포함, 보충 없음), #82 79.6s(dossier + descendant 보충 13.6s). `[curate] TOTAL` 로그가 단계별 breakdown을 찍는다
(seed/ctx/sonnet/verify/save).

## 실패 시 사용자 메시지

각 코드는 `lib/messages.ts`의 `pipeline.*` 엔트리로 매핑된다 (구조: `title` + `body` +
선택적 `actionHref`/`actionLabel`/`altBody`). UI는 헤더·본문·액션이 있는 카드로 렌더.

| 코드 | 카드 헤더 | 비고 |
|------|-----------|------|
| `seed_not_found` | "그 곡을 못 찾았어요" | 다시 입력 안내 |
| `llm_failed` | "추천을 만들지 못했어요" | 타임아웃/절단/하드캡 포함 |
| `all_dropped` | "확인된 추천이 없어요" | verify+필터 전멸 |
| `unknown` | "알 수 없는 오류" | |

(`sync_required`는 auto seed 폐지와 함께 제거됨.) 매핑은 `pipelineErrorFor(code)` 헬퍼로
단방향. 새 코드 추가 시 `lib/messages.ts` + 매핑 + 이 표를 동시에 갱신한다.
