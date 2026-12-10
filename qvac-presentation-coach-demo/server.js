// Presentation coach, local first. Study a topic (and Wikipedia, if asked), present out
// loud with your slides, answer spoken questions, get a spoken summary and a written report. Models:
// TranscribePsy (ears), Qwen3.5 (coach), Supertonic 3 (voice), EmbeddingGemma (index), all through
// @qvac/sdk. Binds 127.0.0.1 only.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createModels, BRAINS, RAM_GB, PRIO } from './lib/models.mjs'
import { decodeWav, encodeWav, analyse, pieces, slice } from './lib/audio.mjs'
import { measure, score as deliveryScore, fillers } from './lib/delivery.mjs'
import { extract, pdfPages, wordCount, MAX_FILE_BYTES } from './lib/text.mjs'
import { study, questions as planQuestions, assess, critique, gradeTalk, advise, retrieve, search, repair, applyFixes, LANGS, AUDIENCES } from './lib/coach.mjs'
import * as store from './lib/store.mjs'
import { vocabularyOf, applyVocabulary, punctuate, needsPunctuation, fixJoints, isPhantom, tooLittleSpeech } from './lib/transcript.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC = path.join(HERE, 'public')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PORT || 3118)
const MAX_AUDIO = 80 * 1024 * 1024 // about 40 minutes of 16 kHz speech
const LOG = process.env.COACH_LOG !== '0'
const MODES = ['present', 'talk', 'qa'] // talk + Q&A, talk only, Q&A only
// The slide viewer is Mozilla's pdf.js, from node_modules (pdfjs-dist, served as two files, nothing else).
const require = createRequire(import.meta.url)
const VENDOR = { 'pdf.min.mjs': require.resolve('pdfjs-dist/build/pdf.min.mjs'), 'pdf.worker.min.mjs': require.resolve('pdfjs-dist/build/pdf.worker.min.mjs') }

const models = createModels()
const busy = new Set()
const notesRunning = new Map() // `${session}:${question}` -> promise of that question's notes

// Fixed lines the coach says between questions, synthesised once per language and face.
const PHRASES = {
  en: { hello: 'Hello. I have read your material. Start whenever you are ready.', start: 'Let us start the questions.', thanks: 'Thank you.', retry: 'Sorry, I did not catch that. Could you answer again?', end: 'That was my last question. Give me a moment to put my notes together.', review: 'Thank you. Give me a moment to put my notes together.' },
  fr: { hello: 'Bonjour. J\'ai lu votre support. Commencez quand vous voulez.', start: 'Passons aux questions.', thanks: 'Merci.', retry: 'Pardon, je n\'ai pas entendu. Pouvez-vous répondre à nouveau ?', end: 'C\'était ma dernière question. Laissez-moi un instant pour rassembler mes notes.', review: 'Merci. Laissez-moi un instant pour rassembler mes notes.' }
}
const phraseCache = new Map()

const log = (...a) => { if (LOG) console.log(new Date().toISOString().slice(11, 19), ...a) }

// ---- HTTP plumbing -----------------------------------------------------------------------------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.wav': 'audio/wav', '.pdf': 'application/pdf' }

function json (res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
function stream (res) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
  return (obj) => { if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n') }
}
function body (req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0
    req.on('data', (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error('Too large'), { code: 413 })); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}
const readJson = async (req) => { try { return JSON.parse((await body(req, 8 * 1024 * 1024)).toString('utf8') || '{}') } catch (e) { if (e.code === 413) throw e; throw Object.assign(new Error('Bad JSON'), { code: 400 }) } }

// Only this page may call the API: the Host must be ours (no DNS rebinding) and a browser Origin, when
// sent, must be ours too.
function allowed (req) {
  const ok = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`])
  if (!ok.has(req.headers.host || '')) return false
  const o = req.headers.origin
  if (o && !ok.has(o.replace(/^https?:\/\//, ''))) return false
  return true
}

function sendFile (res, file, type) {
  res.writeHead(200, { 'content-type': type || TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' })
  fs.createReadStream(file).pipe(res)
}
function serveStatic (req, res, url) {
  let p = decodeURIComponent(url.pathname)
  if (p.startsWith('/vendor/') && VENDOR[p.slice(8)]) return sendFile(res, VENDOR[p.slice(8)], TYPES['.mjs'])
  if (p === '/') p = '/index.html'
  const file = path.normalize(path.join(PUBLIC, p))
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found') }
  sendFile(res, file)
}

// ---- memory, for the status line and the measurements ------------------------------------------

function memoryMB () {
  // This process and every process under it (the SDK runs its models in a worker process).
  try {
    const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number))
    const kids = new Map()
    for (const [pid, ppid] of rows) { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid) }
    const rss = new Map(rows.map(([pid, , r]) => [pid, r]))
    let total = 0; const todo = [process.pid]
    while (todo.length) { const p = todo.pop(); total += rss.get(p) || 0; todo.push(...(kids.get(p) || [])) }
    return Math.round(total / 1024)
  } catch { return null }
}

// ---- files: PDFs kept for the slide viewer, and the web research cache --------------------------

const FILES = path.join(store.DATA, 'files')
const RESEARCH = path.join(store.DATA, 'research')
fs.mkdirSync(FILES, { recursive: true })
fs.mkdirSync(RESEARCH, { recursive: true })
const FILE_ID = /^[0-9a-f]{20}$/
const RESEARCH_DAYS = 7
const researchFile = (topic, audience) => path.join(RESEARCH, crypto.createHash('sha256').update(`${store.topicKey(topic)}|${audience}`).digest('hex').slice(0, 20) + '.json')
function cachedResearch (topic, audience) {
  try {
    const r = JSON.parse(fs.readFileSync(researchFile(topic, audience), 'utf8'))
    return Date.now() - Date.parse(r.at) < RESEARCH_DAYS * 864e5 ? r : null
  } catch { return null }
}

// ---- session helpers ---------------------------------------------------------------------------

const publicSession = (s) => {
  if (!s) return null
  const { material, ...rest } = s
  const st = s.study ? (({ keyPointVectors, ...x }) => x)(s.study) : null
  const kn = s.knowledge ? (({ text, ...x }) => x)(s.knowledge) : null
  return { ...rest, study: st, knowledge: kn, slides: s.slides ? { id: s.slides.id, name: s.slides.name, count: s.slides.pages.length } : null, material: material ? { files: material.files, words: material.words, notesWords: wordCount(material.notes) } : null }
}
const indexOf = (s) => ({ ...store.loadIndex(s.indexKey), keyPointVectors: s.study?.keyPointVectors || [], knowledge: s.knowledgeKey ? store.loadIndex(s.knowledgeKey) : null })
const ms = (t) => Math.round(performance.now() - t)
const vocabOf = (s) => vocabularyOf(s.material?.text?.slice(0, 200000), s.study?.keyPoints?.map((k) => `${k.point} ${k.detail}`).join(' '), (s.slides?.pages || []).join(' '))

async function phrase (lang, key, face = 'f') {
  const k = `${lang}:${key}:${face}`
  if (!phraseCache.has(k)) {
    const p = models.speak(lang, PHRASES[lang][key], face).then((r) => r.wav)
    phraseCache.set(k, p)
    p.catch(() => phraseCache.delete(k))
  }
  return phraseCache.get(k)
}

/** Transcribe a recording: find speech and pauses, cut it into pieces, read each one. Phantom words on
 * a short stretch of sound ("You" on a breath) are dropped. */
async function hearTake (wavBuf, onPiece, vocab = [], prio) {
  const pcm = decodeWav(wavBuf)
  const a = analyse(pcm)
  const parts = pieces(a)
  const segments = []
  const t = performance.now()
  for (let i = 0; i < parts.length; i++) {
    onPiece?.(i, parts.length)
    const text = applyVocabulary(await models.hear(encodeWav(slice(pcm, parts[i])), prio), vocab)
    if (isPhantom(text, parts[i].end - parts[i].start)) continue
    segments.push({ start: parts[i].start, end: parts[i].end, text })
  }
  onPiece?.(parts.length, parts.length)
  const transcript = segments.map((s) => s.text).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  return { pcm, analysis: a, segments, transcript, asrMs: ms(t) }
}

/** The turn the speaker has to answer now (made if needed, with its audio), or null when the Q&A is over. */
async function nextTurn (s) {
  const qa = s.qa
  const last = qa.turns.at(-1)
  if (last && !last.answer) return last
  let turn
  if (last && last.kind === 'question' && last.assess?.followUp) {
    turn = { qi: last.qi, kind: 'followup', text: last.assess.followUp }
  } else {
    const qi = last ? last.qi + 1 : 0
    if (qi >= qa.questions.length) return null
    turn = { qi, kind: 'question', text: qa.questions[qi].question }
  }
  const t = performance.now()
  const spoken = await models.speak(s.lang, turn.text, s.coach)
  turn.audio = store.saveAudio(s.id, `coach-q${turn.qi + 1}${turn.kind === 'followup' ? '-f' : ''}.wav`, spoken.wav)
  turn.audioSec = +spoken.sec.toFixed(2)
  turn.ttsMs = ms(t)
  turn.askedAt = new Date().toISOString()
  qa.turns.push(turn)
  store.save(s)
  return turn
}
const turnView = (s, turn) => turn && ({ qi: turn.qi, kind: turn.kind, text: turn.text, audio: `/api/sessions/${s.id}/audio/${turn.audio}`, number: turn.qi + 1, total: s.qa.questions.length })

async function makeQuestions (s, send) {
  send?.({ type: 'step', step: 'questions', done: 0, total: 1 })
  const t = performance.now()
  const q = await planQuestions({ models, session: s, index: indexOf(s), n: s.nQuestions })
  s.qa = { questions: q.list, turns: [], take: s.presentation?.take || 0 }
  s.timings.questions = ms(t)
  s.stage = 'qa'
  store.save(s)
  log(`questions ${s.id}: ${q.list.length} in ${s.timings.questions} ms, ${q.retries} rule fixes, ${q.rewritten} premise rewrites, ${q.swapped} duplicates swapped, ${q.list.filter((x) => x.expected).length} with a sourced answer, ${q.list.filter((x) => x.basis === 'said').length} on what was said${q.rejected.length ? `; rejected: ${q.rejected.join(' | ')}` : ''}`)
  // The first question's audio is made now, so the Q&A starts the moment the speaker is ready.
  await nextTurn(s)
  send?.({ type: 'step', step: 'questions', done: 1, total: 1 })
  return s.qa
}

// ---- notes on each question, written in the background while the Q&A goes on --------------------

const notesFile = (id, qi) => path.join(store.dir(id), `notes-${qi}.json`)
function loadNotes (id, qi) { try { return JSON.parse(fs.readFileSync(notesFile(id, qi), 'utf8')) } catch { return null } }

/** Clean the answers of one question (joints, mis-hearings) and write the coach's notes on them. */
async function writeNotes (id, qi, prio = PRIO.background) {
  const s = store.load(id)
  const turns = (s?.qa?.turns || []).filter((t) => t.qi === qi && t.answer)
  if (!turns.length) return null
  const t0 = performance.now()
  const vocab = vocabOf(s)
  const cleaned = []
  for (const t of turns) {
    if (t.answer.skipped || !t.answer.text) { cleaned.push(t.answer.text || ''); continue }
    let text = t.answer.text
    if (t.answer.pieces?.length > 1) text = (await fixJoints(models, s.lang, t.answer.pieces, { names: vocab, prio })).texts.join(' ')
    const fixed = await repair({ models, session: s, text, vocabulary: vocab, prio })
    cleaned.push(fixed.text)
  }
  const q = s.qa.questions[qi]
  const n = await critique({ models, session: s, index: indexOf(s), question: q.question, expected: q.expected, turns: turns.map((t, i) => ({ kind: t.kind, question: t.text, answer: cleaned[i], skipped: !!t.answer.skipped })), prio })
  const out = { qi, answers: cleaned, ...n, ms: ms(t0) }
  fs.writeFileSync(notesFile(id, qi), JSON.stringify(out, null, 1))
  log(`notes ${id} q${qi + 1}: ${n.good.length} good, ${n.wrong.length} wrong, ${n.missing.length} missing (${out.ms} ms)`)
  return out
}
function scheduleNotes (id, qi, prio) {
  const key = `${id}:${qi}`
  if (notesRunning.has(key)) return notesRunning.get(key)
  const p = writeNotes(id, qi, prio).catch((e) => { log(`notes ${id} q${qi + 1} failed:`, e.message); return null }).finally(() => notesRunning.delete(key))
  notesRunning.set(key, p)
  return p
}

// ---- the talk, graded in the background while the speaker reads the transcript and answers -----------

const gradeFile = (id) => path.join(store.dir(id), 'talk-grade.json')
const gradesRunning = new Map()
function loadGrade (s) { try { const g = JSON.parse(fs.readFileSync(gradeFile(s.id), 'utf8')); return g.take === s.presentation?.take ? g.grade : null } catch { return null } }
function scheduleGrade (id, prio = PRIO.background) {
  if (gradesRunning.has(id)) return gradesRunning.get(id)
  const p = (async () => {
    const s = store.load(id)
    if (!s?.presentation?.transcript) return null
    const t = performance.now()
    const grade = await gradeTalk({ models, session: s, index: indexOf(s), prio })
    grade.ms = ms(t)
    fs.writeFileSync(gradeFile(id), JSON.stringify({ take: s.presentation.take, grade }))
    log(`talk graded ${id} take ${s.presentation.take} (${grade.ms} ms)`)
    return grade
  })().catch((e) => { log(`talk grade ${id} failed:`, e.message); return null }).finally(() => gradesRunning.delete(id))
  gradesRunning.set(id, p)
  return p
}

// ---- the review --------------------------------------------------------------------------------

const clamp = (v) => Math.round(Math.max(0, Math.min(100, v)))
const REVIEW_VERSION = 2

/** Seconds on each slide, from the page turns recorded during the take. */
function slideTimes (turns, durationSec) {
  if (!turns?.length) return []
  const per = new Map()
  turns.forEach((t, i) => {
    const end = i + 1 < turns.length ? turns[i + 1].at : durationSec
    per.set(t.page, (per.get(t.page) || 0) + Math.max(0, end - t.at))
  })
  return [...per.entries()].sort((a, b) => a[0] - b[0]).map(([page, sec]) => ({ page, sec: +sec.toFixed(1) }))
}

async function review (s, send) {
  const t0 = performance.now()
  const out = { version: REVIEW_VERSION, delivery: {}, answers: [], criteria: [] }
  const tick = (name, done = 0, total = 1) => send({ type: 'step', step: name, done, total })

  // The talk
  if (s.presentation) {
    tick('talk')
    const t = performance.now()
    // Graded in the background during the Q&A; graded now if it is not done yet.
    let g = loadGrade(s)
    if (!g && gradesRunning.has(s.id)) { await gradesRunning.get(s.id); g = loadGrade(s) } // it may be an earlier take's
    out.talk = g || await gradeTalk({ models, session: s, index: indexOf(s) })
    out.talk.waitMs = ms(t)
    out.talk.slides = slideTimes(s.presentation.slideTurns, s.presentation.metrics.durationSec)
    out.delivery.talk = s.presentation.metrics
    tick('talk', 1)
  }

  // The answers: per question, the last live assessment (it covers the follow-up too) and the notes
  // written in the background during the Q&A (written now if they are missing).
  const byQ = new Map()
  for (const turn of s.qa?.turns || []) { if (!turn.answer) continue; if (!byQ.has(turn.qi)) byQ.set(turn.qi, []); byQ.get(turn.qi).push(turn) }
  const qis = [...byQ.keys()].sort((a, b) => a - b)
  if (qis.length) {
    let done = 0
    tick('answers', 0, qis.length)
    const notes = await Promise.all(qis.map(async (qi) => {
      const n = loadNotes(s.id, qi) || await (notesRunning.get(`${s.id}:${qi}`) || scheduleNotes(s.id, qi, PRIO.normal))
      tick('answers', ++done, qis.length)
      return n
    }))
    qis.forEach((qi, k) => {
      const turns = byQ.get(qi)
      const a = turns.at(-1).assess
      const n = notes[k]
      const accuracy = n?.wrong?.length ? Math.min(a.accuracy, 2) : a.accuracy
      out.answers.push({
        qi,
        question: s.qa.questions[qi].question,
        expected: s.qa.questions[qi].expected || null,
        basis: s.qa.questions[qi].basis,
        turns: turns.map((x, i) => ({ kind: x.kind, question: x.text, answer: n?.answers?.[i] ?? x.answer.text, skipped: !!x.answer.skipped, audio: x.answer.audio ? `/api/sessions/${s.id}/audio/${x.answer.audio}` : null })),
        relevance: a.relevance, directness: a.directness, completeness: a.completeness, accuracy,
        note: a.note,
        notes: n ? { good: n.good, wrong: n.wrong, missing: n.missing, better: n.better } : null,
        score: clamp(((a.relevance + a.directness + a.completeness + accuracy) / 20) * 100)
      })
    })
  }
  // Delivery across all spoken answers, measured like the talk (without a length target).
  const answered = (s.qa?.turns || []).filter((x) => x.answer && !x.answer.skipped && x.answer.analysis)
  if (answered.length) {
    const agg = { durationSec: 0, speechSpanSec: 0, pauses: [] }
    for (const x of answered) { agg.durationSec += x.answer.analysis.durationSec; agg.speechSpanSec += x.answer.analysis.speechSpanSec; agg.pauses.push(...x.answer.analysis.pauses) }
    const m = measure({ text: answered.map((x) => x.answer.text).join(' '), analysis: agg, lang: s.lang })
    m.score = deliveryScore(m, { withTarget: false })
    m.startSec = +(answered.reduce((t, x) => t + (x.answer.analysis.startSec || 0), 0) / answered.length).toFixed(1)
    out.delivery.answers = m
  }

  // Scores out of 100: one score for the talk, one for the Q&A, then the overall.
  const crit = []
  if (out.talk) {
    const t = out.talk
    const cov = t.keyPoints.length ? t.keyPoints.reduce((n, k) => n + (k.status === 'covered' ? 1 : k.status === 'partial' ? 0.5 : 0), 0) / t.keyPoints.length : 0
    t.coverage = Math.round(cov * 100)
    t.criteria = [
      { key: 'content', score: clamp(0.6 * t.content.score * 10 + 0.4 * t.coverage - 5 * t.accuracyIssues.length), weight: 25, quote: t.content.quote, comment: t.content.comment },
      { key: 'structure', score: t.structure.score * 10, weight: 15, quote: t.structure.quote, comment: t.structure.comment },
      { key: 'clarity', score: t.clarity.score * 10, weight: 15, quote: t.clarity.quote, comment: t.clarity.comment },
      { key: 'delivery', score: s.presentation.metrics.score.total, weight: 15 }
    ]
    t.score = clamp(t.criteria.reduce((n, c) => n + c.score * c.weight, 0) / 70)
    crit.push(...t.criteria)
  }
  if (out.answers.length) {
    const answersScore = clamp(out.answers.reduce((n, a) => n + a.score, 0) / out.answers.length)
    const dScore = out.delivery.answers?.score.total ?? 0
    out.qa = { answers: answersScore, delivery: dScore, score: clamp(0.75 * answersScore + 0.25 * dScore) }
    crit.push({ key: 'answers', score: answersScore, weight: out.talk ? 30 : 75 })
    if (!out.talk) crit.push({ key: 'delivery', score: dScore, weight: 25 })
  }
  out.criteria = crit
  out.overall = crit.length ? clamp(crit.reduce((n, c) => n + c.score * c.weight, 0) / crit.reduce((n, c) => n + c.weight, 0)) : 0

  tick('advice')
  // The passages behind what went wrong, so the advice can quote real facts instead of inventing them.
  const gaps = [...(out.talk?.keyPoints || []).filter((k) => k.status !== 'covered').map((k) => k.point), ...out.answers.filter((a) => a.score < 70).map((a) => a.question)]
  if (gaps.length) {
    const idx = indexOf(s)
    out.excerpts = [...await retrieve(models, idx, gaps, 3), ...await search(models, idx.knowledge, gaps, 2)]
  }
  const adv = await advise({ models, session: s, review: out })
  delete out.excerpts
  out.headline = adv.headline
  if (out.talk) out.talk.improvements = adv.talk
  if (out.qa) out.qa.improvements = adv.qa
  out.spoken = adv.spoken
  tick('advice', 1)

  // What the coach says to close the call, in its own voice.
  tick('voice')
  try {
    const v = await models.speak(s.lang, adv.spoken, s.coach)
    out.spokenAudio = store.saveAudio(s.id, 'summary.wav', v.wav)
    out.spokenSec = +v.sec.toFixed(1)
  } catch (e) { log('summary voice failed', e.message) }
  tick('voice', 1)

  // Progress on this topic: earlier reviewed sessions, oldest first.
  out.history = store.list().filter((x) => x.topicKey === s.topicKey && x.id !== s.id && x.score != null && x.createdAt < s.createdAt).reverse().map((x) => ({ id: x.id, createdAt: x.createdAt, score: x.score }))
  out.ms = ms(t0)
  return out
}

// ---- routes ------------------------------------------------------------------------------------

async function api (req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean) // api, ...
  const m = req.method

  if (parts[1] === 'status' && m === 'GET') {
    return json(res, 200, {
      models: Object.fromEntries(['ears', 'brain', 'voice', 'index'].map((k) => [k, { label: models.labels[k], status: models.status[k] }])),
      brain: models.brainKey(),
      brains: Object.entries(BRAINS).map(([key, b]) => ({ key, label: b.label, gb: b.gb, fits: RAM_GB >= b.minRamGB })),
      memoryMB: memoryMB(), restarts: models.status.restarts, langs: LANGS
    })
  }

  if (parts[1] === 'brain' && m === 'POST') {
    const { key } = await readJson(req)
    if (!BRAINS[key]) return json(res, 400, { error: 'Unknown model' })
    if (RAM_GB < BRAINS[key].minRamGB) return json(res, 400, { error: `${BRAINS[key].label} needs ${BRAINS[key].minRamGB} GB of memory` })
    if (busy.size) return json(res, 409, { error: 'Wait until the coach has finished' })
    models.useBrain(key).catch((e) => log('model switch failed', e.message))
    return json(res, 200, { brain: key })
  }

  if (parts[1] === 'knowledge' && m === 'GET') return json(res, 200, { packs: store.listPacks() })

  if (parts[1] === 'extract' && m === 'POST') {
    const name = decodeURIComponent(String(req.headers['x-file-name'] || 'file.txt')).slice(0, 200)
    const buf = await body(req, MAX_FILE_BYTES)
    const text = await extract(name, buf)
    if (!text.trim()) return json(res, 422, { error: 'No text found in that file (a scanned PDF has none)' })
    let file = null
    if (/\.pdf$/i.test(name)) {
      // Kept for the slide viewer when its pages are landscape (a deck).
      const p = await pdfPages(buf).catch(() => null)
      if (p?.deck) {
        const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 20)
        fs.writeFileSync(path.join(FILES, `${id}.pdf`), buf)
        file = { id, deck: true, count: p.count, pages: p.pages.map((x) => x.slice(0, 2000)) }
      }
    }
    return json(res, 200, { name, words: wordCount(text), text, file })
  }

  if (parts[1] === 'files' && m === 'GET') {
    const id = String(parts[2] || '').replace(/\.pdf$/, '')
    const p = path.join(FILES, `${id}.pdf`)
    if (!FILE_ID.test(id) || !fs.existsSync(p)) return json(res, 404, { error: 'No such file' })
    return sendFile(res, p, TYPES['.pdf'])
  }

  if (parts[1] === 'hear' && m === 'POST') {
    // Any WAV to text with TranscribePsy (live captions, and the end-to-end test reading the coach's
    // own voice). With ?session=<id>, the material's terms are corrected too.
    const sid = url.searchParams.get('session')
    const ss = sid && /^[a-z0-9-]{8,40}$/.test(sid) ? store.load(sid) : null
    const r = await hearTake(await body(req, MAX_AUDIO), null, ss ? vocabOf(ss) : [], PRIO.live)
    return json(res, 200, { text: r.transcript, ms: r.asrMs, durationSec: r.analysis.durationSec })
  }

  if (parts[1] === 'phrase' && m === 'GET' && LANGS[parts[2]] && PHRASES[parts[2]][parts[3]]) {
    const face = ['f', 'm', 'dots'].includes(url.searchParams.get('face')) ? url.searchParams.get('face') : 'f'
    const wav = await phrase(parts[2], parts[3], face)
    res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'max-age=3600' })
    return res.end(wav)
  }

  if (parts[1] !== 'sessions') return json(res, 404, { error: 'Not found' })

  if (parts.length === 2 && m === 'GET') return json(res, 200, { sessions: store.list() })

  if (parts.length === 2 && m === 'POST') {
    const b = await readJson(req)
    const now = new Date().toISOString()
    if (b.from) {
      // Practise again: same topic, same study, a fresh attempt.
      const src = store.load(String(b.from))
      if (!src?.study) return json(res, 404, { error: 'That session has no study to reuse' })
      const s = store.save({ id: store.newId(), createdAt: now, topic: src.topic, topicKey: src.topicKey, lang: src.lang, mode: src.mode, audience: src.audience, coach: src.coach, web: src.web, targetSec: src.targetSec, nQuestions: src.nQuestions, material: src.material, slides: src.slides, knowledge: src.knowledge, indexKey: src.indexKey, knowledgeKey: src.knowledgeKey, study: src.study, stage: src.mode === 'qa' ? 'qa-prep' : 'present', timings: {} })
      return json(res, 200, publicSession(s))
    }
    const topic = String(b.topic || '').trim().slice(0, 160)
    if (!topic) return json(res, 400, { error: 'Name the topic' })
    const lang = LANGS[b.lang] ? b.lang : 'en'
    const mode = MODES.includes(b.mode) ? b.mode : 'present'
    const files = (Array.isArray(b.files) ? b.files : []).slice(0, 8).map((f) => ({ name: String(f.name || 'file').slice(0, 200), text: String(f.text || '') }))
    const notes = String(b.notes || '').slice(0, 400000)
    const materialText = [notes, ...files.map((f) => f.text)].filter((x) => x.trim()).join('\n\n').slice(0, 600000)
    // The slides: a deck PDF that was added as material and kept by /api/extract.
    const sl = b.slides && FILE_ID.test(String(b.slides.id)) && fs.existsSync(path.join(FILES, `${b.slides.id}.pdf`))
      ? { id: String(b.slides.id), name: String(b.slides.name || 'slides.pdf').slice(0, 200), pages: (Array.isArray(b.slides.pages) ? b.slides.pages : []).slice(0, 300).map((x) => String(x || '').slice(0, 2000)) }
      : null
    // The coach's own knowledge: new files, or a saved set picked again (already indexed).
    const kFiles = (Array.isArray(b.knowledgeFiles) ? b.knowledgeFiles : []).slice(0, 20).map((f) => ({ name: String(f.name || 'file').slice(0, 200), text: String(f.text || '') }))
    const pack = b.knowledgeKey ? store.listPacks().find((p) => p.key === b.knowledgeKey) : null
    const kText = kFiles.map((f) => f.text).filter((x) => x.trim()).join('\n\n').slice(0, 4000000)
    const knowledge = pack
      ? { name: pack.name, files: pack.files, words: pack.words, key: pack.key }
      : kText ? { name: kFiles[0].name.replace(/\.[a-z]+$/i, '') + (kFiles.length > 1 ? ` +${kFiles.length - 1}` : ''), files: kFiles.map((f) => ({ name: f.name, words: wordCount(f.text) })), words: wordCount(kText), text: kText } : null
    const s = store.save({
      id: store.newId(), createdAt: now, topic, topicKey: store.topicKey(topic), lang, mode,
      audience: AUDIENCES[b.audience] ? b.audience : 'intermediate',
      coach: ['f', 'm', 'dots'].includes(b.coach) ? b.coach : 'f',
      web: b.web !== false,
      knowledge, knowledgeKey: pack?.key || null,
      targetSec: Math.round(Math.max(30, Math.min(3600, Number(b.targetSec) || 180))),
      nQuestions: Math.round(Math.max(1, Math.min(20, Number(b.nQuestions) || 3))),
      material: { notes, files: files.map((f) => ({ name: f.name, words: wordCount(f.text) })), words: wordCount(materialText), text: materialText },
      slides: sl,
      stage: 'study', timings: {}
    })
    return json(res, 200, publicSession(s))
  }

  const id = parts[2]
  const s = store.load(id)
  if (!s) return json(res, 404, { error: 'No such session' })
  const action = parts[3]

  if (!action && m === 'GET') return json(res, 200, publicSession(s))

  if (action === 'audio' && m === 'GET') {
    const p = store.audioPath(s.id, parts[4] || '')
    if (!p) { res.writeHead(404); return res.end() }
    return sendFile(res, p, 'audio/wav')
  }

  if (m !== 'POST') return json(res, 404, { error: 'Not found' })

  if (action === 'next') {
    // Read-mostly: returns the waiting turn, or makes it when the last answer is in.
    if (!s.qa) return json(res, 409, { error: 'No questions yet' })
    if (busy.has(s.id)) return json(res, 409, { error: 'The coach is still working on this session' })
    busy.add(s.id)
    try {
      const turn = await nextTurn(s)
      return json(res, 200, { turn: turnView(s, turn), done: !turn })
    } finally { busy.delete(s.id) }
  }

  if (busy.has(s.id)) return json(res, 409, { error: 'The coach is still working on this session' })
  busy.add(s.id)
  try {
    if (action === 'study') {
      const send = stream(res)
      try {
        const t = performance.now()
        const pack = s.knowledge?.key ? store.loadIndex(s.knowledge.key) : null
        const cached = s.web !== false ? cachedResearch(s.topic, s.audience) : null
        const r = await study({
          models, topic: s.topic, material: s.material.text, lang: s.lang, audience: s.audience,
          targetSec: s.mode === 'qa' ? 0 : s.targetSec,
          knowledge: pack?.passages?.length ? { index: pack } : s.knowledge?.text ? { text: s.knowledge.text } : null,
          web: s.web !== false,
          cached,
          step: (step, done, total) => send({ type: 'step', step, done, total })
        })
        if (r.research?.sources?.length && !cached) fs.writeFileSync(researchFile(s.topic, s.audience), JSON.stringify(r.research))
        s.indexKey = r.index.passages.length ? store.saveIndex(s.material.text, { passages: r.index.passages, vectors: r.index.vectors }) : null
        if (s.knowledge?.text && r.index.files) {
          // Keep the files as an index only, and list them so the next session can pick them again.
          const key = store.saveIndex(s.knowledge.text, r.index.files)
          store.savePack({ key, name: s.knowledge.name, words: s.knowledge.words, files: s.knowledge.files })
          s.knowledge = { name: s.knowledge.name, files: s.knowledge.files, words: s.knowledge.words, key }
        }
        // What the coach searches during the session: its files and its web reading, together.
        s.knowledgeKey = r.index.knowledge?.passages?.length ? store.saveIndex(`knowledge|${r.index.knowledge.passages.join('\n')}`, r.index.knowledge) : null
        s.study = { ...r.study, keyPointVectors: r.index.keyPointVectors, passages: r.index.passages.length }
        s.timings.study = ms(t)
        s.stage = s.mode === 'qa' ? 'qa-prep' : 'present'
        store.save(s)
        log(`study ${s.id}: ${s.material.words} words, ${s.study.passages} passages, ${s.study.sections?.studied || 0} sections, web ${s.study.web ? `${s.study.web.sources.length} pages (${JSON.stringify(s.study.web.engines)})` : 'off'}, ${s.timings.study} ms`)
        if (s.mode === 'qa') await makeQuestions(s, send)
        send({ type: 'done', session: publicSession(store.load(s.id)) })
      } catch (e) { log('study failed', e); send({ type: 'error', error: e.message }) }
      return res.end()
    }

    if (action === 'take') {
      const buf = await body(req, MAX_AUDIO)
      const send = stream(res)
      try {
        const take = (s.presentation?.take || 0) + 1
        const audio = store.saveAudio(s.id, `take-${take}.wav`, buf)
        // The slide turns during the take: [{page, at}] in seconds from the start.
        let slideTurns = []
        try { slideTurns = JSON.parse(decodeURIComponent(String(req.headers['x-slides'] || '[]'))).filter((x) => Number.isInteger(x.page) && Number.isFinite(x.at)).slice(0, 2000) } catch {}
        const vocab = vocabOf(s)
        const r = await hearTake(buf, (done, total) => send({ type: 'step', step: 'hear', done, total }), vocab)
        const metrics = measure({ text: r.transcript, analysis: r.analysis, lang: s.lang, targetSec: s.targetSec })
        metrics.score = deliveryScore(metrics)
        s.presentation = {
          take, audio, transcript: r.transcript,
          segments: r.segments.map((x) => ({ ...x, fillers: fillers(x.text, s.lang).map((f) => [f.index, f.length]) })),
          pauses: r.analysis.pauses.filter((p) => p.sec >= 1).map((p) => ({ start: p.start, end: p.end, sec: p.sec })),
          metrics, asrMs: r.asrMs, slideTurns
        }
        s.qa = null; s.review = null
        s.timings.asr = r.asrMs
        store.save(s)
        log(`take ${s.id} #${take}: ${metrics.durationSec}s, ${metrics.words} words, ${r.segments.length} pieces, ASR ${r.asrMs} ms${slideTurns.length ? `, ${slideTurns.length} slide turns` : ''}`)
        send({ type: 'take', presentation: s.presentation })
        if (!r.transcript) { send({ type: 'done' }); return res.end() }
        const p = s.presentation
        const redo = () => {
          p.transcript = p.segments.map((x) => x.text).filter(Boolean).join(' ')
          p.segments = p.segments.map((x) => ({ ...x, fillers: fillers(x.text, s.lang).map((f) => [f.index, f.length]) }))
          p.metrics = measure({ text: p.transcript, analysis: r.analysis, lang: s.lang, targetSec: s.targetSec })
          p.metrics.score = deliveryScore(p.metrics)
        }
        // 1. Clear mis-hearings, fixed before anything is judged; the page re-draws the transcript.
        send({ type: 'step', step: 'clean', done: 0, total: 3 })
        const fixed = await repair({ models, session: s, text: r.transcript, vocabulary: vocab })
        p.rawTranscript = r.transcript
        if (fixed.fixes.length) {
          p.segments = p.segments.map((x) => ({ ...x, text: applyFixes(x.text, fixed.fixes) }))
          p.fixes = fixed.fixes
        }
        s.timings.repair = fixed.ms
        log(`repair ${s.id}: ${fixed.fixes.map((f) => `"${f.heard}" -> "${f.meant}"`).join(', ') || 'none'} (${fixed.ms} ms)`)
        // 2. Punctuation for a piece that came back as one long run (often French): piece by piece, so
        //    the times stay right; a piece whose words changed keeps its raw text.
        send({ type: 'step', step: 'clean', done: 1, total: 3 })
        let t = performance.now()
        if (needsPunctuation(p.segments.map((x) => x.text).join(' '))) {
          let ok = 0
          for (let i = 0; i < p.segments.length; i++) {
            const o = await punctuate(models, s.lang, p.segments[i].text)
            if (o.ok) { ok++; p.segments[i] = { ...p.segments[i], text: o.text } }
          }
          s.timings.punctuate = ms(t)
          log(`punctuate ${s.id}: ${ok}/${p.segments.length} pieces in ${s.timings.punctuate} ms`)
        }
        // 3. The joints between pieces, last (a piece read alone always gets a capital and a full stop):
        //    a full stop where the speaker only paused, or none where a new sentence starts.
        send({ type: 'step', step: 'clean', done: 2, total: 3 })
        t = performance.now()
        const j = await fixJoints(models, s.lang, p.segments.map((x) => x.text), { names: vocab })
        p.segments = p.segments.map((x, i) => ({ ...x, text: j.texts[i] }))
        s.timings.joints = ms(t)
        log(`joints ${s.id}: ${j.changed} of ${Math.max(0, p.segments.length - 1)} changed (${s.timings.joints} ms)`)
        if (process.env.COACH_DEBUG) for (const x of j.seen) log(`  joint: ${x}`)
        redo()
        store.save(s)
        send({ type: 'step', step: 'clean', done: 3, total: 3 })
        send({ type: 'take', presentation: p })
        // Questions are written while the speaker reads the transcript (not in a talk-only session); the
        // talk itself is graded in the background after that, while the speaker answers.
        if (s.mode !== 'talk') await makeQuestions(s, send)
        else { s.stage = 'review'; store.save(s) }
        scheduleGrade(s.id)
        send({ type: 'done', session: publicSession(store.load(s.id)) })
      } catch (e) { log('take failed', e); send({ type: 'error', error: e.message }) }
      return res.end()
    }

    if (action === 'questions') {
      const send = stream(res)
      try { await makeQuestions(s, send); send({ type: 'done', session: publicSession(store.load(s.id)) }) } catch (e) { log('questions failed', e); send({ type: 'error', error: e.message }) }
      return res.end()
    }

    if (action === 'answer' || action === 'skip') {
      if (!s.qa) return json(res, 409, { error: 'No questions yet' })
      const turn = s.qa.turns.at(-1)
      if (!turn || turn.answer) return json(res, 409, { error: 'No question is waiting for an answer' })
      const buf = action === 'answer' ? await body(req, MAX_AUDIO) : null
      const send = stream(res)
      try {
        const t0 = performance.now()
        if (buf) {
          const r = await hearTake(buf, null, vocabOf(s), PRIO.live)
          // An echo of the coach, a cough or a click is not an answer: ask once more instead of scoring it.
          const empty = tooLittleSpeech(r.transcript, r.analysis.voicedSec)
          send({ type: 'heard', text: empty ? '' : r.transcript, ms: r.asrMs })
          if (empty && !turn.retried) {
            turn.retried = true
            store.save(s)
            log(`answer ${s.id} q${turn.qi + 1}: too little speech (${r.analysis.voicedSec} s voiced, "${r.transcript}"), asked again`)
            send({ type: 'retry', audio: `/api/phrase/${s.lang}/retry?face=${s.coach || 'f'}` })
            return res.end()
          }
          const n = s.qa.turns.filter((x) => x.answer).length + 1
          turn.answer = {
            text: empty ? '' : r.transcript,
            pieces: empty ? [] : r.segments.map((x) => x.text),
            audio: store.saveAudio(s.id, `answer-${n}.wav`, buf),
            analysis: { durationSec: r.analysis.durationSec, speechSpanSec: r.analysis.speechSpanSec, voicedSec: r.analysis.voicedSec, startSec: r.analysis.voiced[0]?.start ?? null, pauses: r.analysis.pauses.map((p) => ({ start: p.start, end: p.end, sec: p.sec })) },
            asrMs: r.asrMs
          }
        } else {
          turn.answer = { text: '', skipped: true }
        }
        const first = turn.kind === 'followup' ? s.qa.turns.find((x) => x.qi === turn.qi && x.kind === 'question') : null
        if (turn.answer.skipped) {
          turn.assess = { relevance: 1, directness: 1, completeness: 1, accuracy: 3, note: s.lang === 'fr' ? 'Question passée.' : 'Question skipped.', followUp: '', ms: 0 }
        } else {
          // At most half of the questions get a follow-up, as in a real Q&A.
          const used = s.qa.turns.filter((x) => x.kind === 'followup').length
          const budget = Math.max(1, Math.round(s.qa.questions.length / 2)) - used
          turn.assess = await assess({ models, session: s, index: indexOf(s), turn: { question: turn.text, answer: turn.answer.text }, first: first && { question: first.text, answer: first.answer?.text }, expected: s.qa.questions[turn.qi]?.expected, followUps: budget })
        }
        store.save(s)
        log(`answer ${s.id} q${turn.qi + 1}${turn.kind === 'followup' ? 'f' : ''}: "${turn.answer.text.slice(0, 60)}" asr ${turn.answer.asrMs ?? 0} ms, assess ${turn.assess.ms} ms${turn.assess.wrong ? `, wrong: "${turn.assess.wrong}"` : ''}${turn.assess.followUp ? ', follow-up' : ''}`)
        const next = await nextTurn(s)
        turn.nextReadyMs = ms(t0)
        if (!next) { s.qa.done = true; s.stage = 'review' }
        store.save(s)
        send({ type: 'next', turn: turnView(s, next), done: !next, ms: turn.nextReadyMs })
        // This question is closed (no follow-up coming): its notes are written while the coach asks the
        // next one and the speaker answers it.
        if (!next || next.qi !== turn.qi) scheduleNotes(s.id, turn.qi)
      } catch (e) { log('answer failed', e); send({ type: 'error', error: e.message }) }
      return res.end()
    }

    if (action === 'review') {
      const send = stream(res)
      try {
        const r = await review(s, send)
        s.review = r
        s.timings.review = r.ms
        s.stage = 'done'
        store.save(s)
        log(`review ${s.id}: overall ${r.overall}${r.talk ? `, talk ${r.talk.score}` : ''}${r.qa ? `, Q&A ${r.qa.score}` : ''} in ${r.ms} ms (background jobs preempted so far: ${models.preempted()})`)
        send({ type: 'done', session: publicSession(s) })
      } catch (e) { log('review failed', e); send({ type: 'error', error: e.message }) }
      return res.end()
    }

    return json(res, 404, { error: 'Not found' })
  } finally {
    busy.delete(s.id)
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`)
  if (!allowed(req)) { res.writeHead(403); return res.end('Forbidden') }
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url)
  try {
    await api(req, res, url)
  } catch (e) {
    if (!res.headersSent) json(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code === 413 ? 'That file is too large' : e.message })
    else res.end()
  }
})

server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') throw e
  const url = `http://${HOST}:${PORT}`
  try {
    const r = await fetch(`${url}/api/status`)
    const j = await r.json()
    if (j.models?.ears) { console.log(`The coach is already running at ${url}`); process.exit(0) }
  } catch {}
  console.error(`Port ${PORT} is taken by another program. Start on another port: PORT=<n> npm start`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`Presentation coach: http://${HOST}:${PORT}  (coach model: ${models.labels.brain})`)
  const t = performance.now()
  // English only in the page for now: French loads on first use.
  models.warm(['en']).then(() => {
    log(`models ready in ${ms(t)} ms, memory ${memoryMB()} MB`)
    for (const face of ['f', 'm']) for (const k of Object.keys(PHRASES.en)) phrase('en', k, face).catch(() => {})
  }).catch((e) => log('model load failed:', e.message))
})

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); models.close().finally(() => process.exit(0)) })
