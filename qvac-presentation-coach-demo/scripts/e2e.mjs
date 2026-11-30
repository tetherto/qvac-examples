// End-to-end run through the API with macOS `say` as the speaker: study, a presentation take, spoken
// Q&A (one deliberately vague answer to draw a follow-up), the review. Measures what matters:
// transcript accuracy against the text `say` read, the coach's own voice read back by TranscribePsy,
// latency of every step, and peak memory. Needs the server running (npm start).
//   node scripts/e2e.mjs en|fr [--mode present|talk|qa] [--web on|off] [--n 3] [--base http://127.0.0.1:3118]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d }
const lang = process.argv[2] === 'fr' ? 'fr' : 'en'
const mode = arg('--mode', 'present')
const web = arg('--web', 'on') !== 'off'
const nQ = Number(arg('--n', 3))
const BASE = arg('--base', `http://127.0.0.1:${process.env.PORT || 3118}`)
const fx = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'scripts.json'), 'utf8'))[lang]
const OUT = path.join(HERE, '..', 'data', 'e2e')
fs.mkdirSync(OUT, { recursive: true })

// ---- helpers -----------------------------------------------------------------------------------
async function call (p, opt = {}) {
  const r = await fetch(BASE + p, opt)
  if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`)
  return r
}
const getJson = async (p) => (await call(p)).json()
const postJson = async (p, b) => (await call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()
async function ndjson (p, opt, onEvent) {
  const r = await call(p, { method: 'POST', ...opt })
  const events = []
  let buf = ''
  for await (const chunk of r.body) {
    buf += Buffer.from(chunk).toString('utf8')
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const ev = JSON.parse(line); events.push(ev); onEvent?.(ev)
      if (ev.type === 'error') throw new Error(`${p}: ${ev.error}`)
    }
  }
  return events
}
const plain = (t) => String(t).replace(/\[\[[^\]]*\]\]/g, ' ')
function sayWav (text, name, { lead = 0 } = {}) {
  const aiff = path.join(OUT, `${name}.aiff`); const wav = path.join(OUT, `${name}.wav`)
  execFileSync('say', ['-v', fx.voice, '-o', aiff, text])
  const pad = lead ? ['-af', `adelay=${Math.round(lead * 1000)}:all=1`] : []
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', aiff, ...pad, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav])
  return fs.readFileSync(wav)
}
const words = (t) => String(t).toLowerCase().normalize('NFC').replace(/[’']/g, "'").replace(/[^\p{L}\p{N}'\s-]/gu, ' ').replace(/-/g, ' ').split(/\s+/).filter(Boolean)
function wer (ref, hyp) {
  const r = words(ref); const h = words(hyp)
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)])
  for (let j = 1; j <= h.length; j++) d[0][j] = j
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1))
  return +(d[r.length][h.length] / Math.max(1, r.length)).toFixed(3)
}
const t = () => performance.now()
const ms = (a) => Math.round(performance.now() - a)

// ---- memory, polled during the run --------------------------------------------------------------
let peak = 0
const poll = setInterval(async () => { try { const s = await getJson('/api/status'); peak = Math.max(peak, s.memoryMB || 0) } catch {} }, 1000)

// ---- run ---------------------------------------------------------------------------------------
const report = { lang, mode, startedAt: new Date().toISOString(), steps: {}, turns: [] }
try {
  for (let i = 0; ; i++) {
    const s = await getJson('/api/status')
    if (Object.values(s.models).every((m) => m.status === 'ready')) { report.brain = s.models.brain.label; report.idleMemoryMB = s.memoryMB; break }
    if (i > 300) throw new Error('models never became ready')
    await new Promise((r) => setTimeout(r, 1000))
  }

  // Topic: the material goes through the same file reader the page uses.
  const file = path.join(HERE, 'fixtures', fx.material)
  const ex = await (await call('/api/extract', { method: 'POST', headers: { 'x-file-name': encodeURIComponent(path.basename(file)) }, body: fs.readFileSync(file) })).json()
  let s = await postJson('/api/sessions', { topic: fx.topic, notes: '', files: [{ name: ex.name, text: ex.text }], lang, mode, targetSec: fx.targetSec, nQuestions: nQ, web })
  report.session = s.id
  console.log(`session ${s.id} (${lang}, ${mode}), material ${ex.words} words`)

  let a = t()
  const studySteps = []
  let ev = await ndjson(`/api/sessions/${s.id}/study`, {}, (e) => { if (e.type === 'step') studySteps.push(`${e.step} ${e.done}/${e.total}`) })
  s = ev.at(-1).session
  report.steps.study = ms(a)
  report.study = { keyPoints: s.study.keyPoints.map((k) => k.point), summary: s.study.summary, progress: studySteps.length }
  report.study.web = s.study.web
  console.log(`study ${report.steps.study} ms (web ${s.study.ms.search ?? '-'} ms search, ${s.study.web?.sources?.length ?? 'off'} pages ${JSON.stringify(s.study.web?.engines || {})}), ${s.study.keyPoints.length} key points, ${studySteps.length} progress events`)
  for (const x of s.study.web?.sources || []) console.log(`  web: ${x.host} ${x.words} words, ${x.title}`)
  if (s.study.beyond?.length) console.log(`  beyond: ${s.study.beyond.join(' | ')}`)

  if (mode !== 'qa') {
    const wav = sayWav(fx.presentation, `${lang}-presentation`)
    a = t()
    let takeAt = 0
    ev = await ndjson(`/api/sessions/${s.id}/take`, { headers: { 'content-type': 'audio/wav' }, body: wav }, (e) => { if (e.type === 'take') takeAt = ms(a) })
    report.steps.takeToTranscript = takeAt
    report.steps.takeToQuestions = ms(a)
    s = ev.at(-1).session
    const p = s.presentation
    report.presentation = { durationSec: p.metrics.durationSec, wer: wer(plain(fx.presentation), p.transcript), transcript: p.transcript, metrics: p.metrics, pieces: p.segments.length, asrMs: p.asrMs }
    console.log(`take: ${p.metrics.durationSec}s audio, transcript in ${takeAt} ms (ASR ${p.asrMs} ms, ${p.segments.length} pieces), WER ${report.presentation.wer}, questions ready at ${report.steps.takeToQuestions} ms`)
    console.log(`  delivery: ${p.metrics.wpm} wpm, ${p.metrics.fillers} fillers ${JSON.stringify(p.metrics.fillerCounts)}, ${p.metrics.longPauses} long pauses, score ${p.metrics.score.total}`)
  }
  report.questions = s.qa?.questions || []
  for (const q of report.questions) console.log(`  [${q.basis}] ${q.question}${q.expected ? `  <- "${q.expected}"` : '  (no sourced answer)'}`)

  let turn = s.qa ? (await postJson(`/api/sessions/${s.id}/next`, {})).turn : null
  let k = 0
  const used = new Set()
  while (turn) {
    const coachWav = Buffer.from(await (await call(turn.audio)).arrayBuffer())
    const back = await (await call('/api/hear', { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: coachWav })).json()
    const ttsWer = wer(turn.text, back.text)
    fs.writeFileSync(path.join(OUT, `${lang}-coach-${k + 1}.wav`), coachWav)
    // The simulated speaker: the second question gets a vague answer (it should draw a follow-up),
    // every other turn the answer from the pool that best matches the question's words.
    const qn = turn.text.toLowerCase()
    const answerText = (turn.kind === 'question' && turn.number === 2)
      ? fx.vague
      : fx.answers.map((x) => ({ x, hit: x.keys.filter((key) => qn.includes(key)).length - (used.has(x) ? 0.5 : 0) })).sort((p, q) => q.hit - p.hit)[0].x
    if (typeof answerText !== 'string') used.add(answerText)
    const answerStr = typeof answerText === 'string' ? answerText : answerText.text
    const wav = sayWav(answerStr, `${lang}-answer-${k + 1}`, { lead: 0.8 })
    a = t()
    let heard = null; let heardAt = 0
    ev = await ndjson(`/api/sessions/${s.id}/answer`, { headers: { 'content-type': 'audio/wav' }, body: wav }, (e) => { if (e.type === 'heard') { heard = e.text; heardAt = ms(a) } })
    const next = ev.find((e) => e.type === 'next')
    const row = { n: k + 1, kind: turn.kind, question: turn.text, coachAudioSec: back.durationSec, ttsReadBack: back.text, ttsWer, answer: answerStr, heard, answerWer: wer(answerStr, heard || ''), heardMs: heardAt, nextMs: ms(a) }
    report.turns.push(row)
    console.log(`Q${turn.number}${turn.kind === 'followup' ? ' follow-up' : ''}: "${turn.text}"`)
    console.log(`  coach voice ${back.durationSec}s, read back WER ${ttsWer}; answer WER ${row.answerWer}; heard in ${heardAt} ms, next turn ready in ${row.nextMs} ms`)
    turn = next?.turn || null
    k++
  }

  a = t()
  ev = await ndjson(`/api/sessions/${s.id}/review`, {})
  report.steps.review = ms(a)
  s = ev.at(-1).session
  const r = s.review
  report.review = r
  // Per-answer assessments as the coach saw them live.
  report.assessments = (s.qa?.turns || []).map((x) => ({ kind: x.kind, q: x.text, ...(x.assess || {}) }))
  console.log(`review ${report.steps.review} ms: overall ${r.overall}${r.talk ? `, talk ${r.talk.score}` : ''}${r.qa ? `, Q&A ${r.qa.score}` : ''}`)
  for (const c of r.criteria) console.log(`  ${c.key.padEnd(10)} ${String(c.score).padStart(3)}  ${c.quote ? `"${c.quote}"` : ''}`)
  if (r.talk) for (const kp of r.talk.keyPoints) console.log(`  [${kp.status}] ${kp.point} ${kp.quote ? `<- "${kp.quote}"` : ''}`)
  console.log(`  headline: ${r.headline}`)
  console.log(`  spoken (${r.spokenSec} s): ${r.spoken}`)
  for (const i of r.talk?.improvements || []) console.log(`  talk - ${i.title}: ${i.how}`)
  for (const i of r.qa?.improvements || []) console.log(`  Q&A  - ${i.title}: ${i.how}`)
  for (const x of r.answers) {
    console.log(`  Q${x.qi + 1} ${x.score}: ${x.question}`)
    for (const g of x.notes?.good || []) console.log(`     good: "${g.quote}" ${g.why}`)
    for (const w of x.notes?.wrong || []) console.log(`     wrong: "${w.quote}" -> ${w.correction}`)
    for (const m of x.notes?.missing || []) console.log(`     missing: ${m}`)
    if (x.notes?.better) console.log(`     better: ${x.notes.better}`)
  }
} finally {
  clearInterval(poll)
  report.peakMemoryMB = peak
  report.finishedAt = new Date().toISOString()
  fs.writeFileSync(path.join(OUT, `report-${lang}-${mode}.json`), JSON.stringify(report, null, 1))
  console.log(`peak memory ${peak} MB; report: ${path.join(OUT, `report-${lang}-${mode}.json`)}`)
}
