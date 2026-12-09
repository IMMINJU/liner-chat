# Claude Code 작업 규약 — Liner Chat

이 문서는 매 세션 자동 로드된다. 작업 시작 전에 반드시 한 번 훑고 시작.

## 프로젝트 한 줄

> **"큰 스키마 속의 음악적 친족(kinship)을 찾아주는 큐레이션 챗봇."**
> 좋아하는 시드 곡 1곡 → LLM이 영향원·동료·후속·**친족(kinship, 핵심)** 카테고리로 트랙 추천 → Spotify 검증 → 디깅 체인으로 따라가기.

세부는 [docs/overview.md](docs/overview.md) 참조.

## 로그인 없는 단일 사용자 모드 (중요)

이 앱은 **Spotify 로그인이 없다.** 모든 큐레이션은 고정 익명 사용자 `LOCAL_USER`(`lib/localUser.ts`, id=`'local'`)가 소유한다. Spotify 호출은 **앱 자체 토큰(Client Credentials)**으로 공개 카탈로그(Search/Track/Artist)만 읽는다 — 사용자 OAuth 토큰 없음.

그 결과 **제거된 것**: 라이브러리 동기화, 모드 1(라이브러리 장르 탐색), 플레이리스트 저장, 라이브러리 기반 중복 제외, 라이브러리 기반 auto-seed. **남은 것**: 친족 큐레이션 + Spotify 검증 + 디깅 체인 + 재생(하단 독의 임베드 1개). 자세한 이력은 [docs/auth-flow.md](docs/auth-flow.md).

레거시 테이블(`users`/`auth_tokens`/`liked_tracks`/`top_tracks`/`plays`/`genre_signals`)은 **미사용 상태로 박제**(멀티유저 복원을 쉽게 하기 위함) — 로그인 제거 전환 자체에는 마이그레이션이 없었다. 활성 테이블은 이후 진화 가능: `curations.pipeline_stats`(jsonb, 관측 데이터)가 `0003` 마이그레이션으로 추가됨 ([docs/data-model.md](docs/data-model.md)).

## 동작 모드 (단일)

| 모드 | 트리거 예 | 흐름 |
|------|-----------|------|
| **친족 큐레이션 (유일)** | "Tame Impala Elephant 같은 거" | intent=kinship_curate (시드는 `track_text`/`track_id`만) → Sonnet 5 → Spotify verify(앱 토큰) → 판정(Opus 5) → 4 카테고리 응답 |

(과거 모드 1 "라이브러리 탐색"은 로그인 제거와 함께 폐지됐다.)

## 항상 지켜야 할 것

1. **추천은 트랙 단위.** 아티스트 단위 추천 금지. LLM은 곡명+앨범+연도까지 명시해야 한다.
2. **LLM 응답은 반드시 Spotify Search로 검증.** 검증기는 두 질문을 다른 무게로 심사한다(2026-08-16 개편). **정체성(artist + title)은 정확 일치**가 원칙 — artist는 크레딧 전체 중 정확 일치(콜라보의 2번째 크레딧 허용, 체인 제외는 모든 크레딧 검사), title은 꼬리 부제 제거 후 정확 일치. 완화는 결정적 규칙 몇 개뿐: 크레딧 머리/" / " 부분 포함("Elvis Costello & The Attractions", "LOOΠΔ / ODD EYE CIRCLE"), Spotify 아티스트 엔티티(ID) 해석("이소라"→Lee Sora), 한쪽에만 붙은 부제("Breathe (In the Air)"), in'/ing 철자 — 퍼지 매칭·LLM 재질의는 안 한다. **에디션(album + year)은 거절 대신 선택**: 정체성이 확인됐는데 album/year가 주장과 다르면 정규 에디션(1st 크레딧·비라이브·비컴필 우선, 인기순) 또는 컴필/리이슈 에디션으로 수락하고 표시 연도는 컴필/10년 이상 늦은 판이면 주장(오리지널) 연도. 전부 `pipeline_stats.verify.relaxed`/`canonicalized`로 계측. 그 외 미매치는 조용히 드랍하되 사유(+실패 아티스트의 실제 Spotify 곡 목록)를 보충 프롬프트에 피드백 + `curations.pipeline_stats`에 집계 영속화. **할루시네이션 노출 절대 금지** — 정체성 게이트가 지킨다. 검증은 **앱 토큰(Client Credentials)**으로 공개 `/v1/search`만 호출 (로그인 없음). `lib/spotify/catalog.ts → verifyTrack`, 세부는 [docs/curation-pipeline.md](docs/curation-pipeline.md) §5. 규칙을 고치면 `pnpm tsx scripts/verify-regress.ts`(비용 0)를 먼저 돌린다.
3. **디깅 체인에서 상위 시드의 아티스트는 하위 추천에서 제외.** (`lib/curator.ts → collectChainContext`). 같은 체인을 따라 내려갈 때 이미 나온 아티스트가 반복되지 않게 한다. ※ 과거의 "사용자 라이브러리 중복 제외"는 라이브러리 자체가 없어져 폐지. 남은 중복 제외는 (a) 시드 곡 자신, (b) LLM이 중복 제안한 곡, (c) 체인 상위 아티스트뿐.
4. **kinship 카테고리는 메타-친족이 핵심.** 장르·시대·국적이 다르지만 음악적 DNA로 연결되는 곡. 자세한 철학은 [docs/kinship-prompt.md](docs/kinship-prompt.md). **kinship = 원형(archetype) 공유** (2026-08-15): 사용자의 카논 쌍이 공유하는 건 정조가 아니라 이름 붙일 수 있는 원형(후커 부기 셔플, 스트레이트 에이트 + 중간부 폭발, 토킹 블루스 창법, IV→iv 차용, 휘청이는 셔플 기타 훅)이다 — 무드가 정반대인 쌍(L.A. Woman ↔ La Grange)도 있다. Sonnet은 시드 원형 2~4개를 `seed_archetypes`로 먼저 명명하고(확신 있는 것만, dossier/지식 근거), kinship 후보는 그중 **하나 이상**을 공유해야 하며(`shared_archetype`, 여러 개면 전부 적음), **더 많이 공유할수록 강한 친족이라 fit이 높아야 한다**(생성·판정 콜 모두 1개 6~7 / 2개 8~9 / 3개+ 9~10 감각, 판정 동점은 공유 개수로 tie-break — 2026-08-16), 정조만 같은 곡은 kinship이 아니다. **하드 룰(2026-08-16)**: kinship 후보 6~7 중 최소 3곡은 시드와 다른 장르에서, 같은 장르·연도 차 10년 미만인 곡은 kinship이 아니라 peer(판정 콜 fit ≤5 + Phase B 감사가 장르 겹침·연도로 결정적으로 뒤로 밈, `LEAP_PHASE_B` 기본 on); dossier에 화성 장치가 있으면 후보 중 최소 2곡은 그 장치를 실제로 쓰는 곡 + `progression` 필수([docs/curation-pipeline.md](docs/curation-pipeline.md) §3.5). 일관형/여정형 판단은 큐레이션 전체의 결·배열에만 쓴다. 검증은 [docs/archetype-bench.md](docs/archetype-bench.md)(`pnpm tsx scripts/bench-archetype.ts`). **kinship은 후보 풀로 뽑는다**: 생성 모델이 후보 6~7곡을 `fit`(0~10, 시드와의 실제 DNA 일치도)과 함께 내고, Spotify 검증 뒤 **별도 판정 콜**(`lib/kinshipJudge.ts`, Opus 5·짧은 평가용 시스템 프롬프트, 후보 순서 셔플, 생성 콜의 sonic_link·평론 비교곡·장치 대표곡은 안 보여줌 — "blind"는 이 범위다)로 후보를 다시 채점하고 curator가 판정 fit→`kinship_rank`→생성 fit 순으로 상위 3곡만 노출한다(판정은 후보 ≥2면 돈다)(`lib/curator.ts → selectKinshipByFit`, [docs/curation-pipeline.md](docs/curation-pipeline.md) §6.5). **전 카테고리 풀 + 판정(2026-08-16)**: influence/peer/descendant도 후보를 3/3/2로 넉넉히 내게 하고 같은 판정 콜이 계보 적합도(직접 계보 사실 > 원형·장르 근접 + 시대 방향 > 정조)로 채점해 카테고리 상한(3/3/2)까지만 노출한다(`selectLineageByJudge`, `pipeline_stats.lineagePool`) — peer가 "먼저 떠오른 큰 이름"으로 채워지던 회상 편향에 kinship과 같은 처방을 쓴 것. 근거: 같은 프롬프트로 kinship 칸에 바로 써넣게 하면 시드와 무관한 대표곡(Portishead "Glory Box"류)이 먼저 떠오른 순서로 뽑히고, 생성 콜 안의 fit/rank도 회상 순서를 그대로 따르지만, 평가 모드(별도 판정)에서는 변별력이 생긴다(2026-08-15 실측: Portishead 노출 6/6 → 1/6 — 좁은 범위의 실증이고 전반 품질 향상은 미검증, 2026-08-16 교차검증). 큐레이션 간 이력 기반 회피는 하지 않는다 — 같은 곡의 재등장 자체는 문제가 아니라는 제품 판단.
5. **link_dimensions는 9종 enum 고정**: `mood`, `structure`, `texture`(공간감·밀도 + 편성/음색 팔레트), `narrative`, `groove`, `vocal_style`, `melody`, `progression`, `tempo_feel`(템포 대역·박자·필, 2026-08-16 추가 — dossier가 코드 사이트의 BPM·박자를 같이 가져온다, 추가 검색 없음). 원형 부류도 6종(그루브·발성·화성 장치·구조 사건·텍스처 정체성·템포·박자·필). 새로 추가하려면 enum/zod/tool/문서/UI/메시지/intent/leap 동시 갱신.
6. **Spotify Recommendations API는 절대 사용하지 않는다.** 협업필터링이 사용자가 거부한 "뻔한 추천"의 원인.
7. **LLM 모델 분리 유지** (2026-08-16 상향, minju 승인 — "시간은 걸려도 매칭 품질"): 의도 분류=**Haiku 5.5**(`claude-haiku-5-5`, 2026-12-09 상향·minju 승인 — $0.10/$0.50, strict tool), 친족 추천=**Sonnet 5**(`claude-sonnet-5`, 공시가 $2/$10으로 4.6의 $3/$15보다 싸고 지식이 넓다), kinship 판정(`lib/kinshipJudge.ts`)=**Opus 5**(`claude-opus-5` — 원형 공유 판별은 음악 지식이 핵심이라 최상위, 짧은 콜이라 +$0.03/건), 시드 dossier(`lib/dossier.ts`)=**Haiku 5.5** + 서버측 web_search(리서치·요약이라 빠른 모델, thinking 기본 on이라 effort low). **SDK 1.x(API 2026-10-21)는 모든 모델에서 `temperature`/`top_p`/`top_k`를 거부한다** — 다시 넣지 말 것. Sonnet/Opus를 5.5로 올리려면 강제 `tool_choice`가 400이라 응답 방식부터 바꿔야 한다. 단가는 `lib/usage.ts` PRICES에 같이 유지(4.7 이후 모델은 새 토크나이저라 토큰이 ~30% 많이 잡힌다). 한 쪽에서 모델을 임의로 바꾸지 말 것.
8. **DB 스키마 변경은 반드시 `pnpm db:generate`로 마이그레이션 생성.** 직접 SQL 수정 금지.
9. **추천 신호 우선순위**: 외부 사실(콜라보/투어/직접 언급) → 계보(영향원/동시대/후속) → 프로덕션(프로듀서/레이블) → 소닉(link_dimensions 9종). 외부 사실은 잡힐 때 무조건 표면화하고 sonic_link에 명시. 단 LLM이 모르면 만들지 말 것. **외부 사실과 시드의 코드/장치는 시드 dossier**(`lib/dossier.ts`, 웹 검색, [docs/seed-dossier.md](docs/seed-dossier.md))가 공급한다 — 코드 진행·멜로디 윤곽은 확실히 알거나 dossier에 있을 때만 서술하고, 모르면 흔한 진행(I–V–vi–IV)을 짐작해 붙이지 않는다(프롬프트 4절 "근거 규칙"). 사용자가 참조 곡/축을 지목하면(intent `reference`/`focus_dimension`) 참조 곡은 kinship 후보에 강제 포함된다(노출은 검증·판정 뒤).
10. **청취자 친숙도 조정**: 로그인이 없어 사용자 라이브러리를 프로파일링할 수 없으므로 `librarySophistication`의 **기본값은 `'mixed'`**(라이브러리 부재의 정직한 폴백), `seedPopularity`만 **시드 곡 자체에서 실측**. 단 **사용자가 채팅에서 명시적으로 깊이를 조향하면**(intent `depth`: "더 유명한 걸로"→mainstream, "더 깊게/딥컷"→deep→obscure) 그 **명시 입력 신호**로 채운다 — 라이브러리 *추론*이 아니라 사용자 *선언*이라 정직한 폴백 원칙과 충돌하지 않는다. 프롬프트 4절 "근거 규칙"의 청취자 친숙도(obscure/mainstream) 분기가 이 경로로 재활성화됨. 사용자 요청 원문도 `userNote`로 프롬프트에 조향 힌트로 전달된다(우선순위 최하, 구조·검증 규칙 불변). 라이브러리 기반 sophistication 추론을 되살리려면 멀티유저 복원이 선행돼야 함.
11. **lineage_notes는 큐레이터의 의도**(AccuRadio 채널 헤더 스타일). 단순 "이 곡의 친족"이 아니라 "어떤 청취자에게 어떤 발견을 시키는 큐레이션인지" 명시.

## 디렉터리 지도

```
spotify/
├─ CLAUDE.md                     # ← 지금 보는 파일
├─ AGENTS.md                     # Next.js 16 변경사항 경고 (필독)
├─ docs/                         # 경량 SDD 문서들 (아래 색인 참조)
├─ db/
│  ├─ schema.ts                  # Drizzle 스키마 (12 테이블)
│  ├─ client.ts                  # drizzle(neon(...)) 인스턴스
│  └─ migrations/                # pnpm db:generate로 생성
├─ app/                          # Next.js App Router
│  ├─ page.tsx                   # 메인 (로그인 없음, 바로 채팅)
│  ├─ curations/[id]/page.tsx
│  └─ api/                       # 라우트 핸들러 (chat, curate)
├─ components/                   # HomeChat=입력+곡 목록+대기, SeedHero=시드 커버 재생,
│                                # TrackEntry=트랙 항목, player/PlayerProvider=임베드 1개+하단 독
├─ lib/
│  ├─ spotify/                   # Spotify API 래퍼 (앱 토큰 = Client Credentials)
│  ├─ localUser.ts               # 고정 익명 사용자 LOCAL_USER
│  ├─ intent.ts                  # Haiku 의도 분류 (kinship_curate / small_talk)
│  ├─ kinship.ts                 # Sonnet 친족 추천 (kinship 후보 풀 + fit/rank)
│  ├─ kinshipJudge.ts            # kinship 후보 판정 콜 (Sonnet, temp 0, 셔플·입력 정화)
│  ├─ dossier.ts                 # 시드 dossier (Haiku + web_search, 15s 캡)
│  ├─ harmony.ts                 # 코드명+키 → 로마숫자·장치 (순수 함수)
│  └─ curator.ts                 # 큐레이션 오케스트레이션
└─ .claude/
   └─ commands/                  # /curate 등 슬래시 커맨드
```

## docs 색인

**현행 (로그인 없는 모드 반영됨):**
- [docs/overview.md](docs/overview.md) — 무엇/왜
- [docs/glossary.md](docs/glossary.md) — kinship, sonic_link, 디깅 체인 등 용어 정의
- [docs/data-model.md](docs/data-model.md) — DB 테이블 + invariants
- [docs/curation-pipeline.md](docs/curation-pipeline.md) — 큐레이션 파이프라인 단계별 명세
- [docs/kinship-prompt.md](docs/kinship-prompt.md) — Sonnet 시스템 프롬프트 본문 + 5개 테스트 시드
- [docs/digging-chain.md](docs/digging-chain.md) — 디깅 체인
- [docs/seed-dossier.md](docs/seed-dossier.md) — 시드 dossier(웹 근거 주입)·참조 곡/축 조향·진행 추측 금지
- [docs/archetype-bench.md](docs/archetype-bench.md) — 원형(archetype) 일반화 벤치 (누출 자동 분리한 held-out·만능 픽 침입·typed category; 2026-08-15 수치는 무효 판정됨)
- [docs/intent-prompt.md](docs/intent-prompt.md) — 의도 분류
- [docs/api-contracts.md](docs/api-contracts.md) — API 계약
- [docs/design-system.md](docs/design-system.md) — 팔레트·타이포·화면 구성·재생 구조 (2026-08-16 전면 개편)

**폐지/역사 기록 (로그인 제거로 무효):**
- [docs/auth-flow.md](docs/auth-flow.md) — 무엇이 왜 제거됐는지 기록
- docs/sync.md, docs/genre-classification.md, docs/playlist-save.md — 각각 동기화·모드1·플레이리스트 저장. 기능 자체가 제거됐으므로 구현 가이드로 쓰지 말 것 (SDD 역사 기록).

## 자주 쓰는 명령

```bash
pnpm dev              # 개발 서버
pnpm build            # 프로덕션 빌드 + 타입 체크
pnpm lint             # ESLint

pnpm db:generate      # 스키마 변경 후 마이그레이션 SQL 생성
pnpm db:push          # Neon에 스키마 적용 (개발용)
pnpm db:studio        # Drizzle Studio (브라우저 GUI)

pnpm tsx scripts/report-pipeline-stats.ts [--since=YYYY-MM-DD] [--calibration-only|--exclude-calibration]
                      # pipeline_stats 관측 리포트 (verify/보충/leap/타이밍 집계,
                      # leap Phase B 게이트 판정. read-only, .env.local 자체 로딩)

pnpm tsx scripts/bench-archetype.ts --yes [--tag=name] [--only=id,..] [--repeat=N] [--concurrency=2] [--out=path.json]
                      # 원형 일반화 벤치: 정답이 그 실행의 프롬프트(시스템/dossier)에 있었으면 leaked로
                      # 자동 분리하고 held-out만 헤드라인. 실패 포함 분모, exact 매칭, typed category,
                      # 아티스트 단위 intrusion, 프로비넌스 (⚠ 실비용 — --yes 필수, docs/archetype-bench.md)
pnpm tsx scripts/bench-replay.ts --tag=<t> | --ids=1,2 | --all
                      # 과거 벤치 큐레이션을 현재 하니스 규칙으로 소급 재집계 (비용 0, read-only)
pnpm tsx scripts/bench-compare.ts base.json other.json [...]
                      # arm 비교: 케이스별 중앙값 + 케이스 단위 부호검정 (비용 0)
pnpm tsx scripts/check-harmony.ts
                      # lib/harmony.ts 결정 코드 회귀 검사 (비용 0) — 화성 규칙을 고치면 먼저 돌린다
pnpm tsx scripts/verify-regress.ts [--only=cls,..] [--json=out.json]
                      # Spotify 검증기 회귀 픽스처(scripts/fixtures/verify-cases.ts, 96건) — MISS/오수락 집계.
                      # Spotify 검색만(LLM 0, DB 쓰기 0). 검증 규칙을 고치면 먼저 돌린다

pnpm tsx scripts/sync-kinship-prompt-doc.ts
                      # lib/kinship.ts SYSTEM_PROMPT → docs/kinship-prompt.md 절 미러 (프롬프트 수정 후 실행)

pnpm tsx scripts/calibrate-pipeline.ts --yes [--chain]
                      # 캘리브레이션 러너: 카논+카나리아 시드로 실큐레이션을 돌려
                      # pipeline_stats 표본 능동 축적 (⚠ 실비용 발생 — --yes 필수.
                      # --chain은 1단계 디깅도 실행)
```

DB 작업 시 `DATABASE_URL`이 `.env.local`에 있어야 한다. drizzle.config.ts는 `process.env.DATABASE_URL`을 읽음.

## Next.js 16 주의

`AGENTS.md`에 명시된 대로, 이 프로젝트는 **Next.js 16.2.6**이다. 학습 데이터의 Next.js 13/14/15 패턴이 깨질 수 있다:

- App Router 기본
- Route handler 시그니처, 동적 라우트 params, 캐시 동작 등이 14↔15↔16 사이 변경된 게 있음
- 새 패턴을 작성하기 전 `node_modules/next/dist/docs/` 의 해당 가이드를 한 번 확인할 것

## 디자인 규약

본문은 [docs/design-system.md](docs/design-system.md). 2026-08-21 전면 개편됐다.
아래는 어기면 안 되는 것만.

- **밝은 지면 하나.** paper `#F5F4EC`. 다크 테마도 `prefers-color-scheme`도 지원 안 함.
  (이전의 다크 필름 톤은 폐지됐다.)
- **색은 지면을 덮지 않고 경계가 있는 자리에만.** 색이 크게 깔리는 곳은 페이지당 둘뿐 —
  시드 히어로 패널(leaf)과 kinship 패널(lemon). 나머지 카테고리는 번호 원과 3px 괘선으로만.
- **팔레트**: paper `#F5F4EC` / card `#FFFFFF` / ink `#26312A` / leaf `#3F7A4E` /
  leaf-deep `#2C4A38` / lemon `#F2C230` / lime `#BCD24A` / sky `#8FC3DC` / tint `#E9EEDF`.
  카테고리 색은 influence=leaf, peer=sky, descendant=lime, kinship=lemon.
- **색면 위 글자는 밝기를 뒤집지 않고 전부 ink.** 밝게 뒤집는 곳은 leaf 패널과 재생 독 둘뿐.
- **Spotify 초록 `#1DB954`을 쓰지 않는다.** (예전 조항인 "초록 금지"는 폐지 — leaf가 기준색이다.
  임베드 안의 초록은 우리가 못 바꾼다.)
- **폰트 2종 고정**: Bricolage Grotesque(라틴·숫자·헤드라인) / Gothic A1(한국어).
  새 폰트 추가 금지. 한국어 헤드라인은 Gothic A1 900. 폰트 자체는 아직 확정이 아니고
  `app/layout.tsx`의 next/font 호출 두 줄만 갈아끼우면 바뀐다(컴포넌트는 CSS 변수만 참조).
- **글자 크기는 짝수 px만, 최소 12px.** clamp의 최소·최대값도 짝수.
- **직각과 1px 테두리 금지.** 면은 언제나 둥글다(sm 14 / md 22 / lg 32 / panel 48 / pill).
  **그림자 금지** — 지면과 카드의 색 차이가 층을 만들고, 선택·재생 중은 3px 링으로 표시한다.
  필름 그레인·페이드 괘선·투명 칩은 전부 제거됐다.
- **포커스는 `:focus-visible`에 3px leaf outline + 3px offset.** 노란 패널 안에서는 ink.
- **아이콘 8종**(play/pause/chevron/back/search/alert/check/list), 24px 격자·획 2px.
  **이모지 금지.**
- **홈 입력은 검색바가 아니라 큰 글자 한 줄.** 흰 pill + 오른쪽 CTA 형태 금지. 제출은 Enter.
  밑줄 4px이 큐레이션 중에는 그대로 진행 막대가 된다.
- **임베드는 페이지당 하나**, 하단 독에 고정(`?theme=0`, 카드색 `#1F1F1F`, 높이 80px).
  약관상 가릴 수 없으므로 숨기지 않는다. 트랙 항목에 임베드를 넣지 않는다.
- **카테고리 표시 이름**(내부 enum·DB·프롬프트는 그대로): influence=뿌리가 된 곡,
  peer=같은 시기의 곡, descendant=이어받은 곡, kinship=**멀리서 닮은 곡**.
  화면에서 `친족`은 쓰지 않는다. kinship 패널 안 `the crossing` pill은 유지.
- 에러는 모달 X. 흰 카드 안에 alert 원 + 제목 + 본문.
- 큐레이션 진행 화면은 제품의 절반이다(최대 5분). 완료 체크를 찍지 않고, 막대는 97%에서
  멈추며, 경과와 상한을 같이 적는다.

## 스타일/관행

- TypeScript strict. `any` 금지, 불가피하면 `unknown` 후 좁히기.
- 외부 API 응답은 **zod 스키마로 파싱**해서 들어옴. 모든 LLM tool use 응답도 zod로 검증.
- DB 트랜잭션은 Drizzle `db.transaction`을 사용. upsert가 필요하면 `onConflictDoUpdate`.
- 한국어/영어 코멘트는 자유. 사용자 향 메시지는 한국어.
- **모든 사용자 향 문자열은 `lib/messages.ts`에 모은다.** 컴포넌트/라우트에 인라인 한국어 쓰지 말 것. i18n 도입 시 이 모듈만 교체하면 되도록.
- 시간 값은 `timestamptz` (DB), 코드에선 `Date` 객체로 다룸.
- **비용 정책(2026-08-16, minju)**: 모델 등급을 올리는 건 허용, 웹검색처럼 호출당 비용이 붙는 행위를 *추가*하지 않는다(후보별 grounding·판정 ×N 반복·Sonnet 샤딩 금지). dossier 웹검색(큐레이션당 ≤3회)은 현행 유지·축소 방향으로만. 장치 대표곡 주입(`SEED_DOSSIER_EXEMPLARS`)은 기본 off. **유료 호출(dossier 웹검색·판정 콜)은 기본 on으로 유지**(2026-08-16 확인: 1건 ≈ $0.12~0.16, 미포함 대비 +$0.06 — 실측은 `pipeline_stats.usage`).
- **요청 가드는 켜둔 채로 둔다** (`lib/guard.ts`, 2026-08-16): 로그인이 없어 공개 라우트라 IP별·전역 호출 수와 24시간 추정 지출을 DB로 세어 LLM 호출 전에 거절한다(기본 IP 10분 4건·24시간 25건, 전역 1시간 20건·24시간 60건, 24시간 $8, 같은 시드 10분 중복 안내). 로컬 개발에서 방해되면 `.env.local`에 `GUARD_DISABLED=1`(프로덕션 금지). 캘리브레이션 스크립트는 라우트를 안 거치므로 무관. Anthropic 콘솔 월 지출 한도도 같이 걸어둘 것.
- **외부 호출은 반드시 timeout을 박는다.** 배포는 **Vercel + Fluid Compute**라 함수 wall-clock 한도가 **300초**(plain Hobby의 60초가 아님 — Fluid 토글로 상향). 그래도 한 호출이 무한정 매달리면 안 되므로 모든 외부 호출에 timeout을 건다. 라우트는 `maxDuration = 300`(2026-08-16, 예전 120), 그 안에서 타임아웃 계층이 chat race 280s → 큐레이터 하드캡 240s → Sonnet 1차 90s / 보충 50s / 판정 30s 순으로 좁혀진다(`app/api/*/route.ts`, `lib/curator.ts`, `lib/kinship.ts`). "시간은 오래 걸려도 매칭 품질"이 우선이라는 결정으로 확장했다 — 헤드룸 부족으로 보충·판정·압축 재시도가 잘리지 않게. 짧은 외부 호출 캡은 그대로: Spotify(`lib/spotify/client.ts`) 요청당 10초 + 429 Retry-After 5초 cap, Last.fm(`lib/lastfm.ts`) 5초, 시드 dossier(`lib/dossier.ts`, Haiku+web_search) 20초, Anthropic SDK 백스톱(`lib/anthropic.ts`) 120초·retry 0(kinship 경로는 그 위에서 자체 AbortController로 더 짧게 제어). 새 외부 호출 추가 시 같은 패턴(AbortSignal.timeout 또는 SDK timeout 옵션). ※ Fluid Compute를 끄면 한도가 60초로 떨어져 이 계층이 다시 깨지므로, 끄지 말 것.
- **사용자에게 보이는 시각은 항상 `lib/format.ts`의 `formatAbsKst` / `formatDateKst` / `formatRelativeKo`** 를 거친다. `.toISOString()` / `.toLocaleString()` 직접 호출 금지 (전자는 UTC를 그대로 찍어 한국시간으로 오인됨). 기본은 절대 시각, "마지막 재생"·"recent diggings"처럼 흐름감이 필요한 곳만 상대.

## 작업 시작 시 체크리스트

새 기능을 시작하기 전:

1. [docs/overview.md](docs/overview.md) 와 이 CLAUDE.md를 머릿속에 둔다.
2. 해당 기능에 대응하는 docs 문서가 있는지 확인. 없으면 **작성 후 코드 진입** (경량 SDD).
3. 영향받는 DB 테이블 / API 라우트 / lib 모듈을 미리 파악.
4. 의문점은 minju에게 묻고, 가정하지 말 것.

## 작업 완료 시 체크리스트

기능 구현 후 끝내기 전:

1. `pnpm build`로 타입체크 + 빌드 통과.
2. 변경된 데이터 모델/계약이 docs에 반영됐는지.
3. 새로 만든 외부 API 호출에 에러 처리 / 재시도가 있는지.
4. LLM 응답 시 검증 단계가 누락되지 않았는지.
