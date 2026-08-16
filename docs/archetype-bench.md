# Archetype Bench — "이 곡엔 이 곡" 없이 원형으로 친족을 찾는가

`scripts/bench-archetype.ts`(실행) + `scripts/bench-lib.ts`(케이스·매칭·누출 판정) + `scripts/bench-replay.ts`(과거
큐레이션 소급 재집계). 2026-08-15 도입, **2026-08-16 교차검증 후 하니스 재작성** — 그 전 수치는 아래 "무효 판정"
절 참조.

## 왜

사용자가 직접 든 친족 쌍(프롬프트 3절 "예시 쌍(사용자 카논)")은 정조(mood)가 아니라 **이름 붙일 수 있는 원형**을
공유한다: 후커 부기 셔플, 스트레이트 에이트 드라이브 + 중간부 폭발, 토킹 블루스 창법, IV→iv 차용 하강,
휘청이는 셔플 기타 훅. 무드가 정반대인 쌍(L.A. Woman ↔ La Grange)도 있다. 그런데 파이프라인은
- link_dimensions 1,678개 중 mood 365·texture 352가 1·2위, progression 50(3%),
- lineage_notes 75건 중 63건(84%)이 "일관형" → "같은 온도의 곡" 선별이 사실상 기본,
- 카논 쌍이 나오는 건 프롬프트에 그 쌍이 이름으로 박혀 있어서(Elephant→Well Well Well 11/11, 쌍 제거 시
  0/3)이지 원리를 배워서가 아니었다.

그래서 프롬프트를 **원형 우선**으로 바꿨다(시드 원형 2~4개 명명 → kinship 후보는 그중 하나를 공유해야
함 → 판정 콜도 원형 공유로 채점, 정조/일관형은 큐레이션 전체의 결·배열에만). 이 벤치는 그 변화가
프롬프트에 없는 시드에서 실제로 원형 공유 곡을 꺼내는지 잰다.

## 케이스 (정답 = 외부 사실로 뒷받침되는 "같은 원형" 곡)

케이스 정의는 `scripts/bench-lib.ts` `CASES`가 단일 진실원이다(정답마다 연도·별칭 포함). 요약:

| id | 시드 | 원형 | 정답(exact 매치) | 비고 |
|---|---|---|---|---|
| ipchun | 한로로 입춘 (2023) | IV→iv 차용 하강 + quiet→loud 자기연민 후렴 | Creep, In My Life, Space Oddity, The Air That I Breathe, Get Free | 입춘은 I–iii–IV–iv라 Creep의 III는 없고 IV→iv 꼬리만 공유. 온음 평론이 Creep 비교 |
| creep | Radiohead Creep (1992) | I–III–IV–iv + quiet/loud | The Air That I Breathe(크레딧), Get Free(분쟁 종결·크레딧 미갱신), In My Life, Space Oddity, 입춘 | |
| basket-case | Green Day Basket Case (1994) | 파헬벨 진행 위 스트레이트 에이트 | Go West(PSB·Village People), Streets of London, Graduation, C U When U Get There, Memories, Canon in D | |
| la-grange | ZZ Top La Grange (1973) | 후커 부기 셔플 | Boogie Chillen(1948, 선행 계보), On the Road Again, Bad to the Bone(1982, 후대), Roadhouse Blues, L.A. Woman(시스템 프롬프트 카논 → leaked), Slow Ride | 소송(1995)은 공중영역 판결이라 유사성 판단 없음 |
| subterranean | Bob Dylan Subterranean Homesick Blues (1965) | 속사포 토킹 블루스 | Too Much Monkey Business(Dylan 언급), It's the End of the World(Stipe), Pump It Up(Costello), We Didn't Start the Fire | Radiohead "Subterranean Homesick Alien"은 제목 헌사뿐이라 제거(2026-08-16) |
| hit-the-road | Ray Charles Hit the Road Jack (1961) | 안달루시아 종지 | Runaway, Sultans of Swing(카논 → leaked), Happy Together, Stray Cat Strut, Smooth Criminal, Walk Don't Run | Wikipedia 안달루시아 목록 기준. Santana "Smooth"는 목록에 없어 교체(2026-08-16) |
| attention | NewJeans Attention (2022) | 90s R&B 미니멀 그루브 (부정 대조) | Are You That Somebody, Any Time Any Place, TLC Creep, Right Here (+loose: Brandy, Erykah Badu) | 같은 장르라 규칙상 peer가 정상. 목적: 만능 픽 침입 측정 |
| elephant | Tame Impala Elephant (2012) | 퍼즈 스톰프 + 원초적 보컬 (카논) | Well Well Well(카논 → leaked), I Want You (+loose: Sabbath, T. Rex, Zeppelin, QOTSA) | 복제 외 원형 픽이 나오는지 |
| gstq / la-woman / sultans | 카논 시드 3개 | (프롬프트 3절 "예시 쌍(사용자 카논)") | 파트너 곡(카논 → 기본 leaked, `KINSHIP_CANON_EXAMPLES=0`이면 held-out) | 카논 제거 실험용 |

지표(2026-08-16 하니스):
- **held-out 노출**(헤드라인): 정답이 노출됐고 **그 실행의 프롬프트 입력 어디에도 이름이 없었을 때만**. 누출
  haystack = 실제 시스템 프롬프트 + `pipeline_stats.dossier`의 sameDeviceSongs·similar·factTexts·장치 라벨.
  트랙명이 8자 이상이면 트랙명만으로, 짧으면(Creep·Runaway) 아티스트도 함께 보여야 누출.
- **leaked**: 노출은 됐지만 프롬프트에 이름이 있던 정답 — 따로 센다(지시 순응이지 일반화가 아니다).
- **loose**: 아티스트만 적힌 정답의 아티스트 노출 — 따로 센다(헤드라인 제외).
- **typed**: 노출된 정답의 카테고리가 허용 집합(연도 차 |Δ|≤8 → peer|kinship, 더 이르면 influence|kinship,
  더 늦으면 descendant|kinship)에 드는 비율. 예전 "kinship 정답" 지표는 폐기 — la-grange 부기 계보를 규칙대로
  influence/peer에 두면 벌점을 받는 등 올바른 동작을 벌했다.
- **intrusion**: 만능 정조 픽 **아티스트**(Portishead·Massive Attack·Mazzy Star·Sufjan Stevens·Nick Cave·Elliott
  Smith·Mariya Takeuchi·Sade)가 kinship에 있으면 1(곡 단위였을 땐 같은 아티스트의 다른 곡으로 우회됐다).
- 매칭은 exact(정규화 후 아티스트 일치 + 꼬리 부제 제거 후 트랙 일치, 별칭 허용). 분모는 실패 포함
  (n = 케이스 × 반복). `--repeat=N`이면 케이스별 중앙값/범위와 dossier 장치 일치율(같은 시드에서 device가
  같은 비율)을 낸다. JSON에 프로비넌스(git SHA·dirty·모델·플래그·프롬프트 해시·concurrency)를 남긴다.

## 실행

```
pnpm tsx scripts/bench-archetype.ts --yes --tag=<name> [--only=ipchun,creep] [--repeat=3] --concurrency=2 --out=bench-<name>.json
pnpm tsx scripts/bench-replay.ts --tag=<name>          # 저장된 큐레이션을 현재 규칙으로 재집계 (비용 0)
pnpm tsx scripts/check-harmony.ts                       # 화성 규칙 회귀 (비용 0)
pnpm tsx scripts/bench-compare.ts base.json other.json  # arm 비교(케이스별 중앙값 + 부호검정, 비용 0)
```
저장 query에 `[calibration] [bench:archetype:<tag>]` 마커 — 리포트의 `--exclude-bench`/`--tag` 필터로 분리된다.
--yes 없이는 계획만(프로비넌스·플래그도 이때 확인). 비용: 케이스당 검색 ≤3 + Sonnet 1~2 + 판정 1 (≈$0.1),
시간 ≈ 케이스당 50~80s. arm 비교는 **같은 concurrency·같은 코드(git SHA)·같은 플래그**로만 — JSON의 provenance로 확인.

## 2026-08-15 결과는 무효 판정 (2026-08-16 교차검증)

그날 기록했던 "정답 노출 13→22, intrusion 3/8→1/8, held-out 7/7"은 **의사결정 근거로 쓰지 않는다.** 이유:

- **정답이 프롬프트에 주입돼 있었다.** DEVICE_EXEMPLARS(장치 대표곡)가 dossier를 통해 프롬프트에 들어갔고 그
  목록이 벤치 정답과 거의 같았다. DB `dossier.sameDeviceSongs` 대조: final(#107–114) 정답 노출 22개 중 **16개**가
  그 실행의 프롬프트에 문자 그대로 있던 곡. before(#84–91)도 dossier `similar`(평론 비교곡)와 장치 라벨
  ("In My Life·Creep·Space Oddity형")에 정답명이 있었다. 즉 양쪽 다 held-out이 아니었고, "13→22"도
  "before가 무보조로 더 나았다"도 판정 불가.
- 하니스 결함: 아티스트만 적힌 정답 8개(아무 곡이나 hit), 양방향 부분일치("Smooth"↔"Smooth Criminal"), 실패를
  분모에서 제외(after n=6·final n=7인데 표는 /8), arm마다 concurrency 2/3/4, 케이스당 1회(같은 시드 반복 시
  basket-case 0/0/2/0·elephant 1/2/4/1 분산), 카논 실험의 canon-on Elephant 행을 다른 배치(#113)에서 차용.
- 정답 오류: Santana "Smooth"는 인용한 Wikipedia 안달루시아 목록에 없다(있는 건 "Smooth Criminal") — 잘못된
  exemplar가 프롬프트→모델 출력→정답 채점으로 순환된 실행(#103)도 있었다. Radiohead "Subterranean Homesick
  Alien"은 제목 헌사뿐. Get Free "크레딧 추가"·"소송이 공인" 문구도 과장.

**소급 재집계**(`pnpm tsx scripts/bench-replay.ts --tag=before|final`, 현재 규칙, fact 본문은 옛 행에 없어 누출 하한):

| arm | held-out 총합(케이스별) | leaked | intrusion(케이스) |
|---|---|---|---|
| before #84–91 | **4** (creep 1: Space Oddity · la-grange 1: Slow Ride · attention 2) | 7 | 3 (ipchun·creep Elliott Smith, attention Sade) |
| final #107–114 | **1** (attention: TLC Creep) | 19 | 1 (ipchun Elliott Smith) |

읽기: 무보조 회상은 어느 arm에서도 거의 없었다. 원형 프롬프트의 실제 효과는 위 표로도 못 가른다(before의 4도
평론 비교곡·라벨 누출 하한이라 더 낮을 수 있고, final은 exemplar가 있어 무보조 회상을 시험할 기회 자체가 적었다).
정직한 결론은 **"측정 불가 → 오염원을 빼고 같은 조건에서 반복 측정"**이다.

## 2026-08-16 기준선 (exemplar off, 판정 입력 정화, 하니스 재작성 후)

새 하니스로 돌린 첫 기준선(#123–130, concurrency 2, git bbbce36+dirty, prompt dfbfb055037f, 플래그 SEED_DOSSIER on /
EXEMPLARS off / CANON on). 케이스당 1회라 방향만 읽는다 — 케이스당 3~5회 반복(arm당 ≈$4)은 비용 승인 후.

| 날짜 | tag | held-out 노출 (케이스) | leaked | typed | intrusion | 실패 | 평균 |
|---|---|---|---|---|---|---|---|
| 2026-08-16 | baseline-0816 | **2/8** (la-grange: Slow Ride · subterranean: Pump It Up) | 5 (Air That I Breathe·Boogie Chillen·L.A. Woman·Monkey Business·Well Well Well — 사실 본문/카논/평론 비교곡) | 7/7 | 1/8 (ipchun: Elliott Smith) | 0 | 74.5s |

케이스별 kinship(노출): ipchun Between the Bars·Northern Sky·Fake Plastic Trees(Creep 미등장 — 장치 라벨에서 곡명을 뺀
뒤의 무보조 상태) · creep Everybody Hurts·Every You Every Me·Wise Up · basket-case Misery Business·Stacy's Mom·Sk8er Boi
(in-genre) · la-grange Elephant·L.A. Woman·Seasick Steve · subterranean Gil Scott-Heron·Walk on the Wild Side·Common People ·
hit-the-road Oye Como Va·Entre Dos Aguas·Bamboléo(안달루시아 종지의 장르 밖 공유 — 정답 목록엔 없지만 원형 공유로는
방어 가능) · attention Jorja Smith·Janet Jackson·SZA · elephant Well Well Well·Gloria·Icky Thump. 판정 콜은 8/8 실행
(coverage 1.0), dossier 장치는 8/8 감지(attention은 코드 없음).

읽기: 무보조 held-out은 2/8. 이것이 지금의 정직한 출발점이다 — 원형 프롬프트가 "이 곡"을 재현하는 능력은 낮고,
대신 원형 클래스 안의 다른 곡(안달루시아 → 플라멩코/라틴, 부기 → Seasick Steve)을 낸다. 다음 측정은 이 조건을
고정한 반복(exemplar on/off × judge 조건, 케이스당 3~5회)이며, 그 전까지 프롬프트를 더 손대지 않는다.

## 반복 측정 (2026-08-16, 케이스당 3회, concurrency 2, dossier 캐시 off)

4개 arm(A 기본 / B dossier off / C 장치 대표곡 on / D 판정 off) × 8케이스 × 3회(A·B #131–178, C·D는 크레딧 소진으로 한 번
실패한 뒤 재충전 후 #187–232). 비교는 `pnpm tsx scripts/bench-compare.ts bench-rep-base.json bench-rep-nodossier.json
bench-rep-exemplar2.json bench-rep-nojudge2.json`.

| arm | held-out 노출(회차) | held-out 총 | leaked | kinship held-out | typed | intrusion | 실패 | 실측 $/건 | 평균 |
|---|---|---|---|---|---|---|---|---|---|
| A 기본 (dossier on·판정 on) | 6/24 | 8 | 10 | 2/24 | 18/18 | 3/24 | 0 | **$0.133** | 75s |
| B dossier off | 10/24 | 22 | 4 | 4/24 | 25/26 | 3/24 | 1 | **$0.084** | 66s |
| C 장치 대표곡 on | 4/24 | 5 | 19 | 2/24 | 23/24 | **5/24** | 1 | $0.143 | 77s |
| D 판정 off | 6/24 | 10 | 8 | 1/24 | 18/18 | **5/24** | 1 | $0.125 | 67s |

케이스 중앙값 기준 부호검정(vs A): B held-out 개선 3·악화 0·동률 5(p=0.25), 비용 개선 8/8(p=0.008), 지연 개선 7·악화 1;
C held-out 개선 0·악화 1, intrusion 악화 2(입춘 Elliott Smith 매회 2, attention), leaked 19(주입 순응); D intrusion 악화 1
(attention Sade류), 지연 개선 8/8. 읽기:
- **장치 대표곡(C)은 다시 켤 근거가 없다**: held-out은 늘지 않고 leaked만 19로 뛰며(정답이 프롬프트에 있으니 순응),
  만능 픽 침입이 3→5로 늘었다. 기본 off 유지.
- **판정 콜(D off)은 침입을 3→5로 늘린다**(n=24, 방향은 2026-08-15 Portishead 실험과 일치). $0.008·8s짜리라 유지.
- dossier(B off)는 아래 그대로.
- **dossier의 유료 호출은 이 벤치에서 정답 회수를 늘리지 않았다.** held-out이 B에서 높은 데는 계측 효과가 있다
  (dossier의 사실 본문·평론 비교곡에 정답명이 들어가면 A에선 hit이 "leaked"로 분류된다: A leaked 10 vs B 4). 그러나
  held-out+leaked 합계도 A 18 vs B 26으로 B가 많다(la-grange 부기 계보·subterranean·attention). n=3이고 동률이 많아
  방향만 읽는다.
- intrusion(만능 픽)은 두 arm 모두 3/24(전부 ipchun의 Elliott Smith) — dossier·판정과 무관한 모델 카논.
- 실측 비용(pipeline_stats.usage): dossier가 1건당 +$0.05, +9s. 이 벤치의 정답(유명 "같은 장치" 곡)은 모델이 이미
  아는 곡이라 dossier의 강점(니치 시드의 코드 사실 공급, 진행 추측 방지)이 점수로 안 잡힌다 — ipchun은 두 arm 모두
  0이라 그 강점도 여기선 확인되지 않았다.
- 결정: 사용자 지시대로 유료 호출(dossier·판정)은 기본 on 유지. 다만 "dossier off가 이 벤치에서 못하지 않았다"는
  사실은 기록한다. dossier의 가치는 사람 루브릭(sonic_link의 화성 서술 정확도)으로 따로 봐야 한다.

## 카논 쌍 제거 실험 (2026-08-15 밤) — "예시를 빼도 그 곡이 올라오나?"

`KINSHIP_CANON_EXAMPLES=0`(lib/kinship.ts의 검증 스위치 — 3절 예시 쌍 6불릿과 파트너 곡을 이름으로 언급하는 문장을
전부 걷어낸다; 파트너 곡 언급 0건 확인) 로 카논 시드 4개를 돌리고, 같은 시드를 예시 포함(기본)으로도 돌렸다.
케이스 gstq / la-woman / sultans / elephant, 정답 = 카논 파트너.

| 시드 | 예시 제거: 파트너 제안(pool)/노출 | 예시 포함: 파트너 제안/노출 | 제거 시 kinship에 온 것 |
|---|---|---|---|
| Elephant | Well Well Well 제안 0 / 노출 0 | (#113) 노출 kinship | Temples Shelter Song · Santana Oye Como Va(도리안 vamp) · Wolfmother Woman |
| GSTQ | Birthday 제안 0 / 노출 0 (Stooges Search and Destroy는 노출) | Birthday 제안·노출 kinship | Dead Kennedys · IDLES · Hüsker Dü (같은 장르 — 장르-정의적 원형 규칙 무력) |
| L.A. Woman | Sultans·On the Road Again **제안됨**, 노출 0; La Grange·Old Brown Shoe·She's Electric 제안 0 | Sultans 제안(노출 안 됨) · La Grange 노출(**peer**) · Boogie Chillen 노출(influence) | Highway 61 Revisited · Them Gloria · Television Marquee Moon (토킹/롱폼 원형) |
| Sultans | Things Have Changed 제안 0 (Dylan "Tangled Up in Blue" influence) | Things Have Changed **제안됨**, 노출 안 됨(판정에서 밀림) | Randy Newman Sail Away · Dire Straits Romeo and Juliet |

읽기:
- **아직 아니다.** 예시를 빼면 카논 파트너는 대부분 제안조차 되지 않는다(4시드 중 L.A. Woman→Sultans만 풀에
  올라오고 노출은 0). 대신 **원형 클래스 안의 다른 곡**이 온다 — 일부는 방어 가능한 친족(Search and Destroy,
  Highway 61, Oye Como Va), 일부는 같은 장르 peer(GSTQ).
- 예시가 있어도 이제 파트너가 늘 노출되지는 않는다(Sultans→Things Have Changed, L.A. Woman→Sultans는 제안됐지만
  판정에서 밀림; La Grange는 peer). 판정 콜이 "사용자의 카논"을 특별 취급하지 않기 때문 — 의도된 동작(정조·복제가
  아니라 원형 공유로 채점)이지만, 카논을 보장하려면 판정 밖의 데이터 경로가 필요하다.
- 왜 못 꺼내나: ① 카논 쌍은 원형 클래스 안에서 사용자가 고른 **특정 한 곡**(취향)이라 클래스가 맞아도 그 곡을
  집어낼 근거가 없다 ② 그루브·발성 원형(후커 부기 셔플, 토킹 블루스)은 코드 dossier에 없어 모델의 곡 지식에
  의존한다 — L.A. Woman은 예시가 없으면 "bVII 믹솔리디안 드론"으로 읽고 부기 셔플을 명명하지 못했다 ③ 장르가
  강한 시드(GSTQ)는 장르-정의적 원형으로 in-genre 후보를 채운다.
- 함의: "이 시드엔 이 곡" 없이 **같은 시드**에서 사용자의 특정 픽을 재현하는 건 취향 모델 없이는 원리상 어렵다.
  대신 두 가지가 가능하다 — (a) 카논 쌍을 프롬프트 텍스트가 아니라 **원형 라벨이 붙은 데이터**(사용자 확인 쌍)로
  두고, 새 시드의 원형이 그 쌍의 원형과 겹칠 때 파트너를 후보로 주입(취향의 일반화) (b) 판정 콜이 사용자 확인
  쌍을 높은 fit으로 취급. 둘 다 UI(확인 액션)+DB 테이블이 필요한 제품 기능이라 미구현.
