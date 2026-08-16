/**
 * scripts/sync-kinship-prompt-doc.ts — docs/kinship-prompt.md의 "시스템 프롬프트" 절을
 * lib/kinship.ts의 SYSTEM_PROMPT에서 미러링한다.
 *
 * 왜: 문서가 "단일 진실원"을 자처했지만 실제로는 코드와 손으로 두 벌을 유지하다
 * 어긋났다(2026-08-15 정리). 프롬프트는 코드에서 고치고, 이 스크립트로 문서 절을
 * 다시 쓴다. 문서의 나머지 절(모델/템플릿/Tool/zod/테스트 시드)은 손으로 유지.
 *
 * Run: pnpm tsx scripts/sync-kinship-prompt-doc.ts   (부수효과: docs/kinship-prompt.md 갱신)
 */
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const src = fs.readFileSync(path.join(root, 'lib/kinship.ts'), 'utf8').replace(/\r\n/g, '\n')
const startTok = 'const SYSTEM_PROMPT_FULL = `'
const a = src.indexOf(startTok) + startTok.length
const b = src.indexOf('`\n\n// ---- canon-ablation')
if (a < startTok.length || b < 0) throw new Error('SYSTEM_PROMPT 추출 실패 — lib/kinship.ts 구조가 바뀌었나?')
const prompt = src.slice(a, b)

const docPath = path.join(root, 'docs/kinship-prompt.md')
const raw = fs.readFileSync(docPath, 'utf8')
const crlf = raw.includes('\r\n')
let doc = raw.replace(/\r\n/g, '\n')
const h1 = '## 시스템 프롬프트 (한국어, 최종 본문)'
const h2 = '## User 메시지 템플릿'
const i1 = doc.indexOf(h1)
const i2 = doc.indexOf(h2)
if (i1 < 0 || i2 < 0 || i2 < i1) throw new Error('docs/kinship-prompt.md 절 앵커를 못 찾음')
const quoted = prompt
  .split('\n')
  .map((l) => (l.length ? `> ${l}` : '>'))
  .join('\n')
const section = `${h1}

아래 본문은 \`lib/kinship.ts\`의 \`SYSTEM_PROMPT\`를 그대로 옮긴 것이다(\`pnpm tsx scripts/sync-kinship-prompt-doc.ts\`로
동기화 — 손으로 두 벌 유지하지 않는다). 프롬프트를 고칠 때는 코드를 고치고 이 절을 다시 미러한다.
캐시: 이 텍스트 전체가 \`cache_control: ephemeral\` 프리픽스라 한 글자만 바뀌어도 캐시가 무효화된다.

${quoted}

`
doc = doc.slice(0, i1) + section + doc.slice(i2)
fs.writeFileSync(docPath, crlf ? doc.replace(/\n/g, '\r\n') : doc)
console.log(`[sync-kinship-prompt-doc] ${prompt.length} chars → docs/kinship-prompt.md`)
