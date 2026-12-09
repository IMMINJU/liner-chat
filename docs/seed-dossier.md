# Seed Dossier — 시드 곡의 웹 근거 주입 + 참조 곡 조향 + 진행 추측 금지

2026-08-15 도입. `lib/dossier.ts`, `lib/harmony.ts`, `lib/intent.ts`(reference/focus), `lib/kinship.ts`(프롬프트),
`lib/curator.ts`(배선), `lib/kinshipJudge.ts`(판정 입력).

## 왜 만들었나

한로로 "입춘"(#78) 큐레이션에 Radiohead "Creep"이 없었던 이유를 조사한 결과(2026-08-15 교차검증):

- 파이프라인은 시드의 **화성 입력이 0**이다. Spotify가 audio-features를 신규 앱에 막았고, 프롬프트는
  "너의 음악 지식만으로 판단하라"고 했다.
- Sonnet 4.6은 입춘의 코드를 모른다(직접 물으면 2/2 "모른다"). 그런데 프롬프트가 "코드 진행을 적극
  분석하라"고 요구하니 **가장 흔한 진행(I–V–vi–IV)을 기본값으로 갖다 붙였다**(잘못된 진행이 lineage_notes에
  노출될 수 있는 상태). 사용자가 힌트를 주면 그 힌트를 어설프게 되풀이했다("I–III–IV–I류").
- 방향성 문제: 곡→코드는 유명곡이면 알지만(후보에 Creep이 있으면 "I–III–IV–iv"라고 정확히 씀),
  코드→곡은 약하다("I–III–IV–iv인 곡?" 3/3 Creep을 못 꺼냄).
- 반면 웹 검색 결과 메타데이터에는 코드가 그대로 있었다(Chordify/UG: "F, Am, Bb, Bbm, key F").
  코드를 **주면** 모델은 장치(IV→iv 차용 하강)를 읽고 그 장치를 공유하는 곡(In My Life, Space Oddity,
  Creep)을 찾아낸다 — 부족한 건 추론이 아니라 입력이었다.

그래서 네 겹으로 푼다: ① 추측 금지(프롬프트) ② 시드 dossier(웹 근거 주입) ③ 참조 곡/축 조향(구조화 intent)
④ 장치→대표곡 참고 목록(벤치에서 역방향 회수 실패가 반복돼 후반에 추가 — 아래 §④).

## ① 진행 추측 금지 (프롬프트, `lib/kinship.ts` 4절 "근거 규칙")

- 코드 진행·멜로디 윤곽은 (a) 확실히 아는 유명곡이거나 (b) dossier에 근거가 있을 때만 서술.
- 둘 다 아니면 lineage_notes·sonic_link에 진행을 쓰지 않고 progression 축을 근거로 삼지 않는다.
- 후보 곡의 진행을 확신할 때만 `progression`(로마숫자) 필드에 적는다(모르면 생략) — dossier 장치와의
  대조·관측용으로 `pipeline_stats.proposals[].progression`에 남는다.
- 사용자 향 문장에 "dossier"라는 단어를 쓰지 않는다(사용자는 그 존재를 모른다).

## ② 시드 dossier (`lib/dossier.ts` + `lib/harmony.ts`)

### 파이프라인 위치

`resolveSeed` 뒤, `buildSeedContext`·`collectChainContext`와 **병렬**(`Promise.all`), Sonnet 콜 앞.
15s 캡(`DOSSIER_TIMEOUT_MS`), best-effort — 실패/타임아웃/빈 결과면 프롬프트에 "시드 dossier: 없음
(코드/진행 정보 없음 — 진행을 짐작하지 마라)"가 들어간다. `SEED_DOSSIER=0`이면 비활성.

### 콜 구성

- 모델: Haiku 5.5(`MODELS.dossier`, 2026-12-09 상향) + Anthropic 서버측 `web_search_20250305`(max_uses 3).
  temperature 없음(SDK 1.x가 거부), `output_config.effort: low`, max_tokens 3000(thinking 토큰 포함·토크나이저 +30%). tool_choice는 쓰지 않는다(서버 도구와 클라이언트 도구를 한 스텝에 섞으면 검색이 안 도는
  제약이 있어 JSON 코드블록 텍스트로 받는다).
- 지시: 코드/키는 **검색 결과에 있을 때만**(없으면 null, 짐작 금지) / 외부 사실 ≤4(출처 URL 필수) /
  평론이 **명시적으로** 비교한 곡 ≤3(모델 의견 금지). 로마숫자 분석은 시키지 않는다.
- 로마숫자·장치는 `lib/harmony.ts`가 코드명+키로 **결정적으로** 계산한다. 근거: Haiku가 도수를 틀렸다
  (F–Am–Bb–Bbm in F를 "I–vi–VII–vii"로, Dm–F–G in D dorian을 "i–V–VI"로). 키가 없으면 첫 코드를 tonic으로
  추정하고 "(추정)"을 붙인다. 장치 규칙은 소수의 널리 알려진 패턴만(Creep 진행, IV→iv 차용, bVII, I–V–vi–IV
  계열 순환, 50s, ii–V–I, 단조 i–VI–III–VII, 도리안 vamp, 안달루시아 종지) — 안 잡히면 로마숫자만 준다.
- 인메모리 캐시 24h/200건(시드 track id 키). 같은 시드 재요청·테스트 반복에서 검색 비용을 아낀다.
  Vercel 인스턴스 수명 동안만 — DB 캐시(테이블 `seed_dossiers`)는 후속.

### 프롬프트 주입 (`renderDossierForPrompt`)

user 메시지에 다음 블록:
```
시드 dossier (웹에서 확인한 사실만 — 이 밖의 외부 사실을 단정하지 마라):
- 코드: F–Am–Bb–Bbm (키 F major) = I–iii–IV–iv — 장치: IV→iv 차용 하강 (In My Life·Creep·Space Oddity형) [확신 high]
- 외부 사실: …
- 평론이 비교한 곡: … — …
```
같은 텍스트가 kinship 판정 콜(`lib/kinshipJudge.ts`)에도 들어가 진행 일치도가 fit에 반영된다.

### 실측 (2026-08-15)

| 시드 | 검색 3회 | 코드 | 로마숫자/장치 | 시간 |
|---|---|---|---|---|
| 한로로 입춘 | ✓ | F–Am–Bb–Bbm (F) | I–iii–IV–iv / IV→iv 차용 하강 | 6.7~7.8s |
| Tame Impala Elephant | ✓ | Dm–F–G (D dorian) | i–III–IV / 도리안 vamp | 8.9~12.7s |
| NewJeans Attention | ✓ | 출처마다 다름(medium) | bVI–bVII–I–ii–i–iv 등 | 9.2~13.9s |

e2e(#83, 입춘, 참조 곡 없음): dossier만으로 kinship 1위 Bowie "Space Oddity"("IV→iv 차용 하강의 동형"),
influence에 Beatles "In My Life"·**Radiohead "Creep"**(progression 축). 이전(#78)에는 Creep이 제안조차 안 됐다.

### 비용·지연

- 검색 $10/1k → 콜당 ≤3회 = ≤$0.03 + Haiku 토큰(검색 결과가 입력 토큰으로 잡힘, 수천 tok). 캐시 히트면 0.
- 지연 +7~14s(Sonnet 앞). e2e 총 50~80s(보충 발동 시 상단). 하드캡 100s 안이지만 여유가 줄었다 —
  캘리브레이션에서 `timings`와 보충 발동률을 같이 본다. 넘치면 dossier 캡을 10s로 줄이거나 캐시를 DB로.

### 인용 규약

Anthropic 문서: 웹 검색 결과를 재가공해 사용자에게 보여줄 때는 출처를 표시해야 한다. 지금 dossier는
프롬프트 입력이고 sonic_link가 그 사실을 서술할 수 있으므로 출처 URL을 `pipeline_stats.dossier.sources`에
남긴다. UI에 "출처" 노출은 후속 — 그때까지 sonic_link의 외부 사실 서술은 "평론가 X가 Y와 비교했다" 수준의
요약이며 인용문을 그대로 옮기지 않는다.

## ③ 참조 곡/축 조향 (`lib/intent.ts` → `runCuration({reference, focus})`)

- intent(Haiku)가 사용자가 **다른 곡을 참조점**으로 댔을 때만 `reference {artist?, track, note?}`를,
  연결 축을 명시했을 때만 `focus_dimension`(9종 enum)을 채운다. 시드는 "좋아한다/기준" 곡, 참조 곡은
  "~같은/~처럼/~랑 비슷한" 곡. 실측: "한로로 입춘 코드 진행이 Radiohead Creep이랑 비슷한데 그 축으로" →
  seed=한로로 입춘, reference={Radiohead, Creep, "코드 진행이 비슷"}, focus=progression. "…그루브 비슷한 걸로
  더 깊게" → focus=groove + depth=deep.
- 왜 userNote와 분리하나: 원문 한 문장에 곡이 둘이면 시드 오추출 위험이 있고, 힌트는 우선순위 최하라 약했다.
  구조화 필드는 프롬프트에서 "이 곡을 kinship 후보에 **반드시** 넣고 같은 기준으로 fit/rank를 매겨라 —
  노출은 시스템이 검증 뒤 정한다"로 렌더된다. 즉 참조 곡은 후보 보장이지 노출 보장이 아니다(판정 콜을 거친다).
- 축만 있으면(참조 곡 없음) "이 축의 친족을 우선 찾되 근거는 확실히 아는 것/dossier에서만 — 없으면 억지로
  맞추지 말고 lineage_notes에 밝혀라".
- e2e(#82, 입춘 + Creep 참조): influence에 Creep + In My Life, kinship에 Space Oddity(1위)·Damien Rice·
  Elliott Smith. 참조 곡이 influence로 분류된 건 모델 판단(1993→2022 시간축상 가능) — 카테고리는 강제하지
  않는다.

## 관측 (`pipeline_stats`)

- `dossier: { status, ms, searches, cached, chords{raw,key,roman,device,confidence}|null, tempo{bpm,meter,feel}|null(2026-08-16~, 코드 사이트가 같이 적은 BPM·박자·필 — 추가 검색 없음), facts, factTexts[](≤4·200자), similar[], sameDeviceSongs?[], sources[] }`
- `timings.dossier`(ms), `timings.judge`(ms)로 dossier·판정 콜 시간을 분해 관측(2026-08-16~)
- `proposals[].progression` (LLM이 확신해 적은 후보 진행)
- 리포트(`scripts/report-pipeline-stats.ts`)에 dossier 절은 후속 — 우선 SQL로 본다:
  `SELECT id, pipeline_stats->'dossier'->'chords'->>'device' FROM curations WHERE pipeline_stats ? 'dossier'`.

## ④ 장치 → 대표곡 참고 목록 (`lib/harmony.ts` DEVICE_EXEMPLARS, 2026-08-15 후반 추가)

원형 벤치([archetype-bench.md](archetype-bench.md))에서 모델이 장치를 정확히 명명하고도(파헬벨, 안달루시아
종지) 그 장치를 쓰는 유명곡을 못 꺼내는 사례가 반복됐다(코드→곡 역방향 약점). 그래서 소수의 유명
장치(Creep 진행, IV→iv 차용, 파헬벨, 안달루시아, I–V–vi–IV, 50s, 블루스 3코드, 부기 리프, 도리안 vamp,
단조 i–VI–III–VII)에 대해 위키/공인 사실 기반 대표곡 4~7곡을 표로 두고, dossier가 장치를 감지하면
"같은 화성 장치로 알려진 곡(참고 목록 — 시드별 정답이 아니라 장치의 레퍼런스)"로 프롬프트에 넣는다.
이건 "이 시드엔 이 곡"이 아니라 이론서의 예시 목록에 해당한다 — 후보로 쓸지·시드와 맞는지는 모델과
판정 콜이 정한다. `pipeline_stats.dossier.sameDeviceSongs`로 주입 여부 관측.

**2026-08-16 교차검증 후 기본 비활성(`SEED_DOSSIER_EXEMPLARS=1`일 때만 주입).** 이유:
- 이 목록이 벤치 정답과 거의 같아서 "held-out" 수치를 오염시켰다(final 22 hit 중 16이 그 실행의
  프롬프트에 있던 곡). 위에 적었던 "hit-the-road 0→3, basket-case 0→2"는 원형 일반화가 아니라 주입 순응이었다.
- 출처 오류: Santana "Smooth"는 인용한 Wikipedia 안달루시아 목록에 없다(있는 건 "Smooth Criminal") → 교체.
- 화성 규칙 오탐이 곡 5개로 증폭됐다: parseKey 비앵커("Key: G major"→E major), 키 재추정 뒤 도리안 vamp
  오탐(Dm–G–Em–Am | C major), 같은 4코드 루프가 출처 표기(장/단조)에 따라 다른 목록. → parseKey 앵커,
  상대조 우선 재추정, 도리안 vamp 인접쌍 조건, 4코드 순환 병합, CM7·하이픈 처리(`scripts/check-harmony.ts`).
- 켜더라도 키 추정(keyGuessed) 상태에선 주입하지 않고, 장치 이름에서 곡명·아티스트명을 뺐으며
  (라벨 자체가 후보 이름 주입이었다), 판정 콜에는 보이지 않는다(`renderDossierForJudge`).
- 다시 켜려면: 항목별 출처 URL 재검증 + 단독 플래그 A/B(케이스당 반복) + 벤치 정답과 겹치는 hit 자동 제외
  (하니스가 leaked로 분리한다) 조건을 채운 뒤.

## 하지 않은 것 / 보류

- Hooktheory Trends API(코드→곡 역조회): 문서가 로그인 뒤에 있고 서드파티 이용 조건이 불명확, DB가 서양
  팝 중심이라 한국 인디 커버리지가 낮다. 보류.
- 후보 곡의 코드까지 웹으로 확인(양쪽 grounding): 후보 7곡 × 검색 = 비용·지연 ×N. 후보 자기신고
  `progression` + 판정 콜로 대신한다.
- dossier의 DB 캐시, UI 출처 노출.
