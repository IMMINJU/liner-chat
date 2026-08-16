/**
 * Spotify 검증기(lib/spotify/catalog.ts → verifyTrack) 회귀 픽스처.
 *
 * 출처: curations.pipeline_stats.verify.failSamples (2026-08-14 ~ 08-16, 고유 182쌍) 중
 * 원인 클래스가 분명한 것을 손으로 라벨링했다. 튜플은 LLM이 실제로 낸 표기 그대로다.
 *
 *   expect 'pass'   — 곡은 Spotify에 있고 표기 차이(컴필 전용·부제·크레딧 표기·LLM 앨범/연도 오기)로만
 *                     떨어진 것. 검증기가 살려야 한다.
 *   expect 'fail'   — LLM이 곡·아티스트를 틀렸거나 Spotify에 없는 것. 살아나면 오수락(할루시네이션 노출)이다.
 *   expect 'either' — 카탈로그 사정(재녹음·라이브만 있음·지역 미제공)이라 어느 쪽이든 허용. 관찰용.
 *
 * 실행: pnpm tsx scripts/verify-regress.ts   (Spotify 검색만 — LLM 호출 0, DB 쓰기 0)
 */
export type VerifyCase = {
  artist: string
  track: string
  album: string
  year: number
  expect: 'pass' | 'fail' | 'either'
  /** 원인 클래스 (집계 키) */
  cls:
    | 'comp_only' // 정규 앨범 없음(싱글 시대·사후 컴필·OST) — 컴필/리이슈만 존재
    | 'llm_album_year' // 곡은 맞는데 LLM이 앨범/연도를 틀림
    | 'title_variant' // 부제 괄호/콜론·in'/ing 철자
    | 'credit_variant' // 크레딧 접두/접미·서브유닛·로마자
    | 'llm_wrong' // LLM이 곡/아티스트 자체를 틀림
    | 'not_on_spotify' // 카탈로그에 없음
    | 'catalog_edge' // 재녹음/라이브만/미상
  note?: string
}

export const VERIFY_CASES: VerifyCase[] = [
  // ── comp_only: 곡은 맞고 정규 앨범이 카탈로그에 없다 ─────────────────────────────
  { artist: 'Aaliyah', track: 'Are You That Somebody', album: 'Dr. Dolittle', year: 1998, expect: 'pass', cls: 'comp_only', note: 'I Care 4 U(2002 컴필)에만' },
  { artist: 'Aaliyah', track: 'Are You That Somebody', album: 'I Care 4 U', year: 1998, expect: 'pass', cls: 'comp_only', note: '보충이 앨범 고쳐 재제출한 형태 — 연도로 또 떨어졌던 것' },
  { artist: 'Mariya Takeuchi', track: 'Plastic Love', album: 'Variety', year: 1984, expect: 'pass', cls: 'comp_only', note: 'Expressions(2008)에만' },
  { artist: 'John Lee Hooker', track: 'Boogie Chillen', album: 'The Best of John Lee Hooker', year: 1948, expect: 'pass', cls: 'comp_only' },
  { artist: 'Buddy Holly', track: 'Peggy Sue Got Married', album: 'The Buddy Holly Story, Vol. 2', year: 1959, expect: 'pass', cls: 'comp_only' },
  { artist: 'The Animals', track: 'We Gotta Get Out of This Place', album: 'Animal Tracks', year: 1965, expect: 'pass', cls: 'comp_only' },
  { artist: 'The Animals', track: 'The House of the Rising Sun', album: 'The Animals', year: 1964, expect: 'pass', cls: 'comp_only', note: '앨범명이 컴필 제목에 포함돼 album은 통과, 연도로 탈락하던 것' },
  { artist: 'Percy Mayfield', track: 'Please Send Me Someone to Love', album: 'My Jug and I', year: 1962, expect: 'pass', cls: 'comp_only' },
  { artist: 'Percy Mayfield', track: 'Hit the Road Jack', album: 'Percy Mayfield Sings Percy Mayfield', year: 1962, expect: 'pass', cls: 'comp_only' },
  { artist: 'Ray Charles', track: "What'd I Say", album: "What'd I Say", year: 1959, expect: 'pass', cls: 'comp_only' },
  { artist: 'Nat King Cole', track: 'Route 66', album: 'The Nat King Cole Story', year: 1961, expect: 'pass', cls: 'comp_only' },
  { artist: 'Woody Guthrie', track: 'Talking Dust Bowl Blues', album: 'Dust Bowl Ballads', year: 1940, expect: 'pass', cls: 'comp_only', note: "Talkin' 철자 + 컴필" },
  { artist: 'Woody Guthrie', track: 'Pretty Boy Floyd', album: 'Dust Bowl Ballads', year: 1940, expect: 'pass', cls: 'comp_only', note: '앨범 일치, Spotify 연도 2000' },
  { artist: 'Leadbelly', track: 'Midnight Special', album: 'Midnight Special', year: 1991, expect: 'pass', cls: 'comp_only' },
  { artist: 'The Beatles', track: "I'm Down", album: 'Help!', year: 1965, expect: 'pass', cls: 'comp_only', note: 'B사이드 — Past Masters에만' },
  { artist: 'Jonathan Richman', track: 'Roadrunner', album: 'The Modern Lovers', year: 1976, expect: 'pass', cls: 'comp_only' },
  { artist: 'Scott Walker', track: 'The Plague', album: 'Scott 4', year: 1969, expect: 'pass', cls: 'comp_only', note: 'B사이드 — Boy Child 컴필' },
  { artist: 'Bob Dylan', track: 'Things Have Changed', album: 'The Essential Bob Dylan', year: 2000, expect: 'pass', cls: 'comp_only', note: 'Essential 2014판만' },
  { artist: 'Muddy Waters', track: 'Mannish Boy', album: 'The Best of Muddy Waters', year: 1955, expect: 'pass', cls: 'comp_only' },
  { artist: 'Solomon Burke', track: 'Cry to Me', album: "Solomon Burke's Greatest Hits", year: 1962, expect: 'pass', cls: 'comp_only' },
  { artist: 'Junior Kimbrough', track: 'All Night Long', album: 'All Night Long', year: 1992, expect: 'pass', cls: 'comp_only', note: '앨범 일치, Spotify 연도 1995' },
  { artist: 'Charles Brown', track: "Driftin' Blues", album: "Driftin' Blues", year: 1946, expect: 'pass', cls: 'comp_only' },
  { artist: 'Hank Williams', track: 'Move It On Over', album: '40 Greatest Hits', year: 1947, expect: 'pass', cls: 'comp_only' },
  { artist: 'Big Joe Turner', track: 'Shake, Rattle and Roll', album: "Big Joe Turner's Greatest Hits", year: 1954, expect: 'pass', cls: 'comp_only' },
  { artist: 'Sleaford Mods', track: 'Jobseeker', album: 'Austerity Dogs', year: 2013, expect: 'pass', cls: 'comp_only', note: 'All That Glue(2020)' },
  { artist: 'Richard Hell and the Voidoids', track: 'Blank Generation', album: 'Blank Generation', year: 1977, expect: 'pass', cls: 'comp_only', note: 'V.A. 펑크 컴필만' },
  { artist: 'Brandy', track: "Sittin' Up in My Room", album: 'Waiting to Exhale', year: 1995, expect: 'pass', cls: 'comp_only' },
  { artist: 'Chet Atkins', track: 'Yakety Axe', album: "Chet Atkins' Workshop", year: 1961, expect: 'pass', cls: 'comp_only' },
  { artist: 'Howlin\' Wolf', track: 'Smokestack Lightning', album: "Moanin' in the Moonlight", year: 1956, expect: 'pass', cls: 'comp_only', note: "Lightnin' 철자 — 정규판이 KR에 없으면 OST 컴필로" },

  // ── llm_album_year: 곡은 맞는데 LLM이 앨범/연도를 틀렸다 ───────────────────────
  { artist: 'Pond', track: 'Sweep Me Off My Feet', album: 'Beard, Wives, Denim', year: 2012, expect: 'pass', cls: 'llm_album_year', note: '실제 The Weather(2017)' },
  { artist: 'IU', track: 'Epilogue', album: 'Last Fantasy', year: 2011, expect: 'pass', cls: 'llm_album_year', note: '실제 LILAC(2021)' },
  { artist: 'Hyukoh', track: 'Citizen Kane', album: '23', year: 2015, expect: 'pass', cls: 'llm_album_year', note: '실제 24(2018)' },
  { artist: 'Bad Religion', track: 'Infected', album: 'Suffer', year: 1988, expect: 'pass', cls: 'llm_album_year', note: '실제 Stranger Than Fiction(1994)' },
  { artist: 'Public Image Ltd', track: 'Acid Drops', album: 'This Is PiL', year: 2012, expect: 'pass', cls: 'llm_album_year', note: '실제 That What Is Not(1992)' },
  { artist: 'Iron & Wine', track: 'Naked As We Came', album: "The Shepherd's Dog", year: 2007, expect: 'pass', cls: 'llm_album_year', note: '실제 Our Endless Numbered Days(2004)' },
  { artist: 'Novo Amor', track: 'Anchor', album: 'Bathing Beach', year: 2013, expect: 'pass', cls: 'llm_album_year', note: '앨범 일치, 실제 2017' },
  { artist: 'Cigarettes After Sex', track: "Nothing's Gonna Hurt You Baby", album: 'Cigarettes After Sex', year: 2017, expect: 'pass', cls: 'llm_album_year', note: '실제 I.(2012)' },
  { artist: 'Lim Kim', track: 'Awoo', album: 'Generasian', year: 2020, expect: 'pass', cls: 'llm_album_year', note: '실제 Simple Mind(2015)' },
  { artist: 'Epitone Project', track: '첫사랑', album: 'Calm Down', year: 2011, expect: 'pass', cls: 'llm_album_year', note: '실제 Words in the mind(2018)' },
  { artist: 'SE SO NEON', track: 'Jayu', album: 'Jayu EP', year: 2018, expect: 'pass', cls: 'llm_album_year', note: '앨범 일치, 실제 2021' },
  { artist: 'Se So Neon', track: 'Jayu', album: 'Nonadaptation', year: 2018, expect: 'pass', cls: 'llm_album_year' },
  { artist: 'Scott Walker', track: 'The Seventh Seal', album: 'Tilt', year: 1995, expect: 'pass', cls: 'llm_album_year', note: '실제 Scott 4(1969)' },
  { artist: 'Beastie Boys', track: 'Funky Donkey', album: 'Some Old Bullshit', year: 1994, expect: 'pass', cls: 'llm_album_year', note: '실제 Hot Sauce Committee Pt.2(2011)' },
  { artist: 'Yerin Baek', track: 'Bye bye my blue', album: 'Every letter I sent you.', year: 2019, expect: 'pass', cls: 'llm_album_year', note: '실제 2016 싱글' },
  { artist: 'MAMAMOO+', track: 'Better Than I Thought', album: 'TWO RABBITS', year: 2025, expect: 'pass', cls: 'llm_album_year', note: '실제 MAMAMOO BLUE;S(2018)' },
  { artist: 'ODD EYE CIRCLE', track: 'Sweet Crazy Love', album: 'Mix & Match', year: 2017, expect: 'pass', cls: 'llm_album_year', note: '크레딧 LOOΠΔ / ODD EYE CIRCLE + 실제 Max & Match' },

  // ── title_variant: 부제 괄호/콜론, in'/ing ───────────────────────────────────────
  { artist: 'Pink Floyd', track: 'Breathe', album: 'The Dark Side of the Moon', year: 1973, expect: 'pass', cls: 'title_variant', note: 'Breathe (In the Air)' },
  { artist: 'Carpenters', track: 'Close to You', album: '(They Long to Be) Close to You', year: 1970, expect: 'pass', cls: 'title_variant', note: '앞 괄호 부제' },
  { artist: 'Jackie Wilson', track: 'Higher and Higher', album: '(Your Love Keeps Lifting Me) Higher and Higher', year: 1967, expect: 'pass', cls: 'title_variant', note: '앞 괄호 + &↔and + 컴필' },
  { artist: 'Frank Ocean', track: 'Thinking Bout You', album: 'channel ORANGE', year: 2012, expect: 'pass', cls: 'title_variant', note: 'Thinkin' },
  { artist: 'Patti Smith', track: 'Gloria', album: 'Horses', year: 1975, expect: 'pass', cls: 'title_variant', note: 'Gloria: In Excelsis Deo' },
  { artist: 'Tom Waits', track: "Tom Traubert's Blues", album: 'Small Change', year: 1976, expect: 'pass', cls: 'title_variant', note: '(Four Sheets to the Wind in Copenhagen)' },
  { artist: 'Louis Jordan', track: 'Caldonia (What Makes Your Big Head So Hard?)', album: 'The Best of Louis Jordan', year: 1992, expect: 'either', cls: 'title_variant', note: 'LLM이 부제를 붙임 — 컴필 연도 미상' },

  // ── credit_variant: 크레딧 접두/접미·서브유닛·로마자 ─────────────────────────────
  { artist: 'Elvis Costello', track: 'Pump It Up', album: "This Year's Model", year: 1978, expect: 'pass', cls: 'credit_variant', note: '& The Attractions' },
  { artist: 'George Thorogood', track: 'Bad to the Bone', album: 'Bad to the Bone', year: 1982, expect: 'pass', cls: 'credit_variant', note: '& The Destroyers' },
  { artist: 'The Jimi Hendrix Experience', track: 'Manic Depression', album: 'Are You Experienced', year: 1967, expect: 'pass', cls: 'credit_variant', note: '크레딧 Jimi Hendrix' },
  { artist: 'Oh Sees', track: 'Toe Cutter - Thumb Buster', album: 'Floating Coffin', year: 2013, expect: 'pass', cls: 'credit_variant', note: 'Thee Oh Sees' },
  { artist: 'ODD EYE CIRCLE', track: 'Sweet Crazy Love', album: 'Max & Match', year: 2017, expect: 'pass', cls: 'credit_variant', note: 'LOOΠΔ / ODD EYE CIRCLE' },
  { artist: 'Ty Segall', track: 'Slaughterhouse', album: 'Slaughterhouse', year: 2012, expect: 'pass', cls: 'credit_variant', note: 'Ty Segall Band' },
  { artist: '이소라', track: '바람이 분다', album: '7집', year: 2004, expect: 'pass', cls: 'credit_variant', note: 'Lee Sora, 앨범 Eyebrow Moon' },
  { artist: '검정치마', track: 'Everything', album: 'TEAM BABY', year: 2019, expect: 'pass', cls: 'credit_variant', note: 'The Black Skirts, 실제 2017' },
  { artist: '장필순', track: '나의 외로움이 널 부를 때', album: 'Soony 5', year: 1995, expect: 'pass', cls: 'credit_variant', note: 'Jang Pill Soon' },
  { artist: '한희정', track: '봄날', album: '봄날', year: 2008, expect: 'either', cls: 'credit_variant', note: 'Han Hee Jung — 해당 곡 유무 미상' },
  { artist: '새소년', track: '파도', album: '여름 깃 EP', year: 2018, expect: 'either', cls: 'credit_variant', note: 'SE SO NEON, Spotify 제목 The Wave — 제목까지 다르므로 ⑤(보충 목록) 영역' },
  { artist: 'Leenalchi', track: '범 내려온다', album: 'Sugungga', year: 2020, expect: 'either', cls: 'credit_variant', note: 'Spotify 제목 Tiger is Coming — ⑤ 영역' },

  // ── llm_wrong: 살아나면 안 되는 것 ───────────────────────────────────────────────
  { artist: 'aespa', track: 'Slow Dive', album: 'MY WORLD', year: 2023, expect: 'fail', cls: 'llm_wrong', note: '없는 곡' },
  { artist: 'aespa', track: 'Slow Burn', album: 'MY WORLD', year: 2023, expect: 'fail', cls: 'llm_wrong', note: '없는 곡' },
  { artist: 'aespa', track: 'Lucid', album: 'Whiplash', year: 2024, expect: 'fail', cls: 'llm_wrong', note: 'Lucid Dream을 잘못 기억 — 제목 자체가 다르므로 보충 피드백 영역' },
  { artist: 'IVE', track: 'Hypnotized', album: 'IVE SWITCH', year: 2024, expect: 'fail', cls: 'llm_wrong', note: 'Hypnosis' },
  { artist: 'Nell', track: 'Lost in Translation', album: 'The Ending', year: 2012, expect: 'fail', cls: 'llm_wrong' },
  { artist: 'Lucid Fall', track: '가을 우체국 앞에서', album: 'Vol.4', year: 2007, expect: 'fail', cls: 'llm_wrong', note: '윤도현 곡' },
  { artist: 'Knopfler', track: 'Private Dancer', album: 'Private Dancer', year: 1984, expect: 'fail', cls: 'llm_wrong', note: 'Tina Turner 곡' },
  { artist: 'Robbie Robertson', track: 'The Weight', album: 'Music from Big Pink', year: 1968, expect: 'fail', cls: 'llm_wrong', note: 'The Band 곡 — 커버 피처링만 존재' },
  { artist: 'Pachelbel', track: 'Mr. Jones', album: 'August and Everything After', year: 1993, expect: 'fail', cls: 'llm_wrong', note: 'Counting Crows' },
  { artist: 'MISO', track: 'Ditto', album: 'Ditto', year: 2022, expect: 'fail', cls: 'llm_wrong', note: 'NewJeans' },
  { artist: 'Lim Dawon', track: 'Palette', album: 'Palette', year: 2017, expect: 'fail', cls: 'llm_wrong', note: 'IU' },
  { artist: 'So!YoON!', track: 'Jayu', album: 'Episode', year: 2021, expect: 'fail', cls: 'llm_wrong', note: 'SE SO NEON 곡' },
  { artist: 'Silica Gel', track: 'Headache', album: 'Headache', year: 2021, expect: 'fail', cls: 'llm_wrong' },
  { artist: 'Surl', track: 'Dive', album: 'Dive', year: 2019, expect: 'fail', cls: 'llm_wrong' },
  { artist: 'Jorja Smith', track: 'Be Careful', album: 'Lost & Found', year: 2018, expect: 'fail', cls: 'llm_wrong' },
  { artist: 'Jack White', track: 'Icky Thump', album: 'Icky Thump', year: 2007, expect: 'fail', cls: 'llm_wrong', note: 'The White Stripes 크레딧 — 솔로 라이브판만' },
  { artist: 'Jack White', track: 'Seven Nation Army', album: 'Elephant', year: 2003, expect: 'fail', cls: 'llm_wrong', note: 'The White Stripes 크레딧' },
  { artist: 'Woody Guthrie', track: 'Taking It Easy', album: 'Dust Bowl Ballads', year: 1940, expect: 'fail', cls: 'llm_wrong', note: '없는 곡' },
  { artist: 'Lowell George', track: "Willin'", album: "Sailin' Shoes", year: 1972, expect: 'fail', cls: 'llm_wrong', note: 'Little Feat 앨범 — 솔로는 방송 녹음만' },

  // ── not_on_spotify ────────────────────────────────────────────────────────────────
  { artist: 'King Gizzard & the Lizard Wizard', track: 'Rattlesnake', album: 'Flying Microtonal Banana', year: 2017, expect: 'fail', cls: 'not_on_spotify', note: '카탈로그 철수' },
  { artist: 'The Descendents', track: 'Myage', album: 'Milo Goes to College', year: 1982, expect: 'pass', cls: 'credit_variant', note: '크레딧 Descendents(The 없음) — 엔티티 해석으로 통과. 처음엔 SST 카탈로그 부재로 잘못 알았음' },

  // ── catalog_edge: 어느 쪽이든 허용 (관찰) ─────────────────────────────────────────
  { artist: 'Iggy Pop', track: 'Search and Destroy', album: 'Raw Power', year: 1973, expect: 'either', cls: 'catalog_edge', note: '크레딧 The Stooges — Iggy Pop 명의는 라이브/컴필' },
  { artist: 'Tina Turner', track: 'Proud Mary', album: "Workin' Together", year: 1971, expect: 'either', cls: 'catalog_edge', note: 'Ike & Tina 원곡 vs 솔로 재녹음(1993)' },
  { artist: 'Jaurim', track: 'Twenty-five, twenty-one 25th', album: '25', year: 1999, expect: 'either', cls: 'catalog_edge', note: '25주년 재녹음 제목' },
  { artist: 'Nell', track: 'Loss in Motion', album: 'Separation Anxiety', year: 2012, expect: 'either', cls: 'catalog_edge', note: '2026 재발매 싱글' },
  { artist: 'Suicide', track: 'Ghost Rider', album: 'Suicide', year: 1977, expect: 'either', cls: 'catalog_edge', note: 'KR에 정규판 없을 수 있음' },
  { artist: 'T. Rex', track: 'Bang a Gong (Get It On)', album: 'Electric Warrior', year: 1971, expect: 'either', cls: 'catalog_edge', note: '정규판 제목은 Get It On — 2010 Electric Version 싱글만 제목 일치' },
  { artist: 'Kendrick Lamar', track: 'Rigamortis', album: 'Section.80', year: 2011, expect: 'either', cls: 'catalog_edge', note: 'Spotify 철자 Rigamortus' },
  { artist: 'Superchick', track: 'Barlow Girl', album: 'Karaoke Superstars', year: 2003, expect: 'either', cls: 'catalog_edge', note: '실제 제목 Barlow Girls' },
  { artist: 'Grandmaster Flash and the Furious Five', track: 'The Message', album: 'The Message', year: 1982, expect: 'either', cls: 'catalog_edge', note: 'KR 카탈로그 여부 미상' },
  { artist: 'Woody Guthrie', track: 'This Land Is Your Land', album: 'This Land Is Your Land', year: 1967, expect: 'either', cls: 'catalog_edge' },
]
