// What the coach does with the models: study the material (and the web, if asked), write questions,
// judge each answer live, write notes on each answer, grade the talk and write the advice. Every model
// answer is JSON with a fixed shape; scores the model gives are 1 to 5 or 1 to 10, every quote is
// checked against the transcript or the sources before it is shown, and delivery is measured in code
// (lib/delivery.mjs).
import { passages, sections, spread, wordCount, verifyQuote, cosine, sentences } from './text.mjs'
import { research as webResearch, topicTerms } from './web.mjs'
import { PRIO } from './models.mjs'

export const LANGS = { en: 'English', fr: 'French' }
const inLang = (lang) => lang === 'fr'
  ? 'Write every text value in French (France). Address the speaker as "vous".'
  : 'Write every text value in English. Address the speaker as "you".'
const ASR_NOTE = 'The speaker\'s words come from a speech recognition model: ignore missing punctuation, capitals and small transcription slips, and never grade spelling.'

// Who the speaker is talking to. It changes the research, the brief, the questions, how answers are
// judged and the advice.
export const AUDIENCES = {
  novice: 'The audience is new to the topic. They need plain words, every term explained, analogies and concrete examples; their questions are "what does that mean", "why does it matter", "can you give an example".',
  intermediate: 'The audience knows the basics of the topic. They want the how and the why, trade-offs and practical use; their questions ask for reasons, comparisons and applications.',
  expert: 'The audience are experts on the topic. Basics bore them; they want evidence, numbers, methods, limits, edge cases and counter-arguments, and their questions probe exactly those.'
}
// What the coach looks up on the web for each audience.
const LOOK_FOR = {
  novice: 'a plain explanation of the basics, everyday examples and analogies, and the questions beginners usually ask',
  intermediate: 'how it works, practical use, trade-offs and comparisons with alternatives',
  expert: 'technical details and data, records and numbers, the latest developments, limits, criticism and open debates'
}
const aud = (s) => AUDIENCES[s?.audience] || AUDIENCES.intermediate

const MAX_SECTIONS = 14
const MAX_WEB_PASSAGES = 320
const SUPPORTED = 0.63 // cosine from which a source backs a point (EmbeddingGemma, calibrated on pairs that do and do not back each other: backed pairs 0.68 to 0.97 in English and across English and French, unrelated ones 0.33 to 0.58)
const SAME_QUESTION = 0.85 // cosine above which two questions ask the same thing (EmbeddingGemma: a real duplicate measured 0.87, two different cost questions 0.83)
const SHORT = 1100 // words: material this short is studied in one pass

const str = (max) => ({ type: 'string', ...(max ? { maxLength: max } : {}) })
const arr = (items, min, max) => ({ type: 'array', items, minItems: min, maxItems: max })
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const of5 = { type: 'integer', enum: [1, 2, 3, 4, 5] }
const of10 = { type: 'integer', enum: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }

// ---- study -------------------------------------------------------------------------------------

/**
 * Read the material the way a coach would before a rehearsal: look the topic up on the web for this
 * audience (when asked), index every passage, take notes section by section, then write the brief
 * (summary, key points, likely questions, points beyond the material). `step(name, done, total)`
 * reports real progress. `cached` is earlier research on the same topic and audience, reused.
 */
export async function study ({ models, topic, material, lang, step, targetSec = 0, audience = 'intermediate', knowledge = null, web = false, cached = null }) {
  // About one key point per 30 s of talk (3 to 8); a Q&A without a talk gets 5.
  const nKey = targetSec ? Math.max(3, Math.min(8, Math.round(targetSec / 30))) : 5
  const t0 = performance.now()
  const words = wordCount(material)
  const out = { source: words >= 40 ? 'material' : 'model', words, ms: {} }
  const index = { passages: [], vectors: [] }
  let notes = ''

  // 1. The web, for this audience: the coach's own reading, kept apart from the speaker's material.
  let found = null
  if (web) {
    let t = performance.now()
    if (cached?.sources?.length) {
      found = cached
      step('search', 1, 1)
    } else {
      step('search', 0, 1)
      const q = await models.json({
        system: `You plan web research for a presentation coach who must know a topic before a rehearsal. ${AUDIENCES[audience] || AUDIENCES.intermediate}`,
        user: `Topic: ${topic}\n${words >= 40 ? `\nThe speaker's material starts with:\n<<<\n${String(material).split(/\s+/).slice(0, 220).join(' ')}\n>>>\n` : ''}\nWrite 3 web search queries in English, each 3 to 8 words, that find ${LOOK_FOR[audience] || LOOK_FOR.intermediate}. Name the topic itself in every query, never a neighbouring one.`,
        schema: obj({ queries: arr(str(90), 3, 3) }),
        predict: 160
      })
      const queries = [topic, ...q.data.queries.filter((x) => x.trim() && x.trim().toLowerCase() !== topic.toLowerCase())].slice(0, 4)
      found = await webResearch(queries, { topic, step: (d, n) => step('search', d, n) })
      found.at = new Date().toISOString()
    }
    out.ms.search = ms(t)
    out.web = { audience, queries: found.queries, engines: found.engines, sources: found.sources.map((s) => ({ title: s.title, url: s.url, host: s.host, words: s.words })), at: found.at }
    if (found.sources.length) {
      const wp = []; const src = []
      found.sources.forEach((s, i) => { for (const p of passages(s.text)) { wp.push(p); src.push(i) } })
      const keep = spreadIdx(wp.length, MAX_WEB_PASSAGES)
      const pass = keep.map((i) => wp[i]); const from = keep.map((i) => src[i])
      step('webindex', 0, pass.length)
      t = performance.now()
      const vectors = await models.embed(pass, (d, n) => step('webindex', d, n))
      index.web = { passages: pass, vectors, src: from }
      out.ms.webIndex = ms(t)
    }
  }

  // 2. The speaker's material.
  if (out.source === 'material') {
    const pass = passages(material)
    step('index', 0, pass.length)
    let t = performance.now()
    const vectors = await models.embed(pass, (d, n) => step('index', d, n))
    index.passages = pass; index.vectors = vectors
    out.ms.index = ms(t)
    const secs = sections(pass)
    if (words <= SHORT) {
      notes = material
      out.sections = { studied: 1, total: 1 }
      step('read', 1, 1)
    } else {
      const picked = spread(secs, MAX_SECTIONS)
      out.sections = { studied: picked.length, total: secs.length }
      const facts = []
      t = performance.now()
      for (let k = 0; k < picked.length; k++) {
        step('read', k, picked.length)
        const [text, i] = picked[k]
        const r = await models.json({
          system: `You are a presentation coach getting ready to coach someone on their own material. You take precise notes. ${inLang(lang)}`,
          user: `Topic: ${topic}\n\nSection ${i + 1} of ${secs.length} of the speaker's material:\n<<<\n${text}\n>>>\n\nNote up to 6 facts from this section that a listener must take away, each one short sentence that keeps the concrete numbers, names and claims. Then note up to 3 terms a listener might ask about.`,
          schema: obj({ facts: arr(str(240), 1, 6), terms: arr(str(60), 0, 3) }),
          predict: 500
        })
        facts.push(`Section ${i + 1}:\n- ${r.data.facts.join('\n- ')}${r.data.terms.length ? `\nTerms: ${r.data.terms.join(', ')}` : ''}`)
      }
      step('read', picked.length, picked.length)
      out.ms.read = ms(t)
      notes = facts.join('\n\n')
    }
  }

  // 3. The coach's reference files, indexed once and reused (they can be large: they are only searched).
  let files = null
  if (knowledge?.index) {
    files = knowledge.index
  } else if (knowledge?.text && wordCount(knowledge.text) >= 40) {
    const kp = passages(knowledge.text)
    step('knowledge', 0, kp.length)
    const t = performance.now()
    files = { passages: kp, vectors: await models.embed(kp, (d, n) => step('knowledge', d, n)) }
    out.ms.knowledge = ms(t)
  }
  index.files = files
  index.knowledge = joinIndex(files, index.web)

  // 4. The brief.
  step('brief', 0, 1)
  let t = performance.now()
  const ref = index.knowledge?.passages?.length ? await search(models, index.knowledge, [topic, notes.slice(0, 1500) || topic], 8) : []
  if (out.source !== 'material' && ref.length) out.source = 'web'
  const given = out.source === 'material'
    ? `${words <= SHORT ? 'The speaker\'s material' : 'Your notes on the speaker\'s material'}:\n<<<\n${notes}\n>>>`
    : out.source === 'web'
      ? `The speaker gave no material, only the topic${material.trim() ? ` and this line: "${material.trim()}"` : ''}. Write the brief from your research below.`
      : `The speaker gave no material, only the topic${material.trim() ? ` and this line: "${material.trim()}"` : ''}. Write the brief from well-established general knowledge, and leave out precise figures you are not sure of.`
  const withBeyond = ref.length && out.source === 'material'
  const r = await models.json({
    system: `You are a presentation coach. You write the brief you will hold the speaker to: what a strong talk on this topic must get across. ${AUDIENCES[audience] || AUDIENCES.intermediate} ${inLang(lang)}`,
    user: `Topic: ${topic}\n\n${given}\n\nWrite:\n- summary: 2 or 3 sentences on what the ${out.source === 'material' ? 'material' : 'topic'} says.\n- keyPoints: exactly ${nKey} points a strong talk${targetSec ? ` of ${fmtMin(targetSec)}` : ''} must make: the central ideas a listener should leave with, the core mechanism or argument first${out.source === 'material' ? ', together covering the main parts of the material in its order' : ''}. Each is one idea, not a lone number. "point" is under 14 words; "detail" is one sentence with the supporting fact or number.\n- likelyQuestions: 6 questions this audience would ask, each under 22 words, each one answerable from ${out.source === 'material' ? 'the material' : 'the sources'}${ref.length ? ' or your research' : ''}.${withBeyond ? '\n- beyond: up to 3 points from your research that this audience would expect and the speaker\'s material does not cover, each under 20 words, each stated in the research, each written as the fact itself (never "the material does not cover", never about the speaker or the talk).' : ''}${ref.length ? `\n\nYour research (not the speaker's material):\n<<<\n${ref.join('\n---\n')}\n>>>` : ''}`,
    schema: obj({ summary: str(600), keyPoints: arr(obj({ point: str(120), detail: str(300) }), nKey, nKey), likelyQuestions: arr(str(200), 6, 6), ...(withBeyond ? { beyond: arr(str(200), 0, 3) } : {}) }),
    predict: 1400
  })
  out.ms.brief = ms(t)
  Object.assign(out, r.data)
  step('brief', 1, 1)

  t = performance.now()
  out.beyond ??= []
  index.keyPointVectors = await models.embed(out.keyPoints.map((k) => `${k.point}. ${k.detail}`))
  out.ms.keyPoints = ms(t)
  out.ms.total = ms(t0)
  return { study: out, index, research: found }
}

/** One searchable index from the coach's files and its web reading (either may be missing). */
export function joinIndex (a, b) {
  if (!a?.passages?.length) return b?.passages?.length ? { passages: b.passages, vectors: b.vectors } : null
  if (!b?.passages?.length) return a
  return { passages: [...a.passages, ...b.passages], vectors: [...a.vectors, ...b.vectors] }
}
const spreadIdx = (n, max) => (n <= max ? Array.from({ length: n }, (_, i) => i) : Array.from({ length: max }, (_, k) => Math.round((k * (n - 1)) / (max - 1))))

// ---- questions ---------------------------------------------------------------------------------

/**
 * The Q&A plan: `n` questions, warm-up to hardest, tied to what the speaker said, to what they skipped
 * and to what the audience knows. Every question carries the answer a strong reply gives, copied from
 * the sources: a question nothing in the sources answers is replaced, because the coach could neither
 * judge the reply nor say what a good one sounds like.
 */
export async function questions ({ models, session, index, n }) {
  const { topic, lang, study: s } = session
  const talk = session.presentation?.transcript || ''
  const q0 = talk ? [talk.slice(0, 2000), ...s.keyPoints.map((k) => k.point)] : s.keyPoints.map((k) => k.point)
  const [context, ref] = await Promise.all([retrieve(models, index, q0, Math.min(12, 4 + n)), search(models, index.knowledge, q0, Math.min(10, 3 + n))])
  // The talk sentence by sentence, numbered: a question on what was said points at a sentence by its
  // number instead of copying words (a 9B model paraphrases when it copies).
  const talkSents = talk ? sentences(talk, 30).slice(0, 160) : []
  const kp = s.keyPoints.map((k, i) => `${i + 1}. ${k.point}`).join('\n')
  const who = talk
    ? 'You are the sharpest informed listener in the room, asking questions in the live Q&A right after the talk.'
    : 'You are on an interview panel, questioning the speaker on the topic out loud.'
  const audience = `${aud(session)} Ask the questions this audience would ask.`
  const rules = [
    `Exactly ${n} questions, ordered from a warm-up to the hardest, each on a different point.`,
    'Each question is spoken: at most 25 words, one question mark, one idea, no preamble ("Great talk", "Thank you").',
    talk ? 'basis "said": the question picks up something the speaker actually said, in sentence number "sentence" of the talk, and asks them to go further (a reason, a limit, an example, a consequence). At least half of the questions are of this kind. For any other basis, "sentence" is 0.' : 'Cover different key points; each question needs a real explanation, not a one-word fact.',
    talk ? 'basis "skipped": the question goes after a key point the talk skipped or left thin. At least one question is of this kind.' : 'At least one question asks the speaker to apply the topic to a concrete case.',
    'basis "material": any other question on the topic.',
    'answer: in one sentence, the fact a strong reply gives, taken from the talk, the excerpts or the reference knowledge. Only ask a question that those sources answer.',
    'Never build a question on a claim that is not in the talk, the material or your reference knowledge (no invented premise such as "why is X better than Y" when nothing says it is). Never name a tool, a person or a number that is not in them.',
    'Only a "said" question may say the speaker said, mentioned or highlighted something, and only what that sentence says. A "skipped" or "material" question never does.',
    'keyPoint is the number of the key point the question tests, or 0 if none.',
    ...(ref.length || s.beyond?.length ? ['At least one question may go beyond the speaker\'s material, on something this audience would expect, if the reference knowledge answers it.'] : [])
  ]
  const schema = (count) => obj({ questions: arr(obj({ basis: { type: 'string', enum: talk ? ['said', 'skipped', 'material'] : ['material'] }, sentence: { type: 'integer', enum: Array.from({ length: talkSents.length + 1 }, (_, i) => i) }, question: str(220), answer: str(260), keyPoint: { type: 'integer', enum: Array.from({ length: s.keyPoints.length + 1 }, (_, i) => i) } }), count, count) })
  const base = `Topic: ${topic}\n\nKey points of the brief:\n${kp}\n\n${talk ? `The talk (transcript), sentence by sentence:\n<<<\n${talkSents.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n>>>\n\n` : ''}Excerpts from the material:\n<<<\n${context.join('\n---\n') || '(none)'}\n>>>\n\n${ref.length ? `Your own reference knowledge (not the speaker's):\n<<<\n${ref.join('\n---\n')}\n>>>\n\n` : ''}${s.beyond?.length ? `Points beyond the speaker's material: ${s.beyond.join('; ')}\n\n` : ''}Questions an audience would likely ask:\n- ${s.likelyQuestions.join('\n- ')}\n\nRules:\n- ${rules.join('\n- ')}`
  const t = performance.now()
  const ask = (user, count) => models.json({ system: `${who} ${audience} ${inLang(lang)}`, user, schema: schema(count), predict: 300 + count * 130, temp: 0.4, seed: Math.floor(Math.random() * 1e6) })
  let list = (await ask(base, n)).data.questions
  // A question that claims the speaker said something they did not, or whose answer no source gives
  // (checked by meaning, sentence by sentence, with EmbeddingGemma), is rewritten once, then replaced
  // by a likely question from the brief.
  const srcSentences = [...sentences(talk, 30), ...[...context, ...ref].flatMap((p) => sentences(p, 30))].filter((x) => wordCount(x) >= 4)
  const srcVecs = srcSentences.length ? await models.embed(srcSentences) : []
  const ground = async (qs) => {
    const todo = qs.filter((q) => q.grounded === undefined && q.answer?.trim())
    if (!todo.length) return
    const v = await models.embed(todo.map((q) => q.answer))
    todo.forEach((q, i) => {
      let best = -1; let at = -1
      srcVecs.forEach((x, j) => { const c = cosine(v[i], x); if (c > best) { best = c; at = j } })
      q.grounded = best >= SUPPORTED
      q.source = at >= 0 ? srcSentences[at] : ''
    })
  }
  const why = (q) => (q.basis === 'said' && !(q.sentence >= 1 && q.sentence <= talkSents.length) ? 'no sentence of the talk' : q.basis !== 'said' && CLAIMS[lang].test(q.question) ? 'claims the speaker said it' : q.basis !== 'said' && !q.spare && !q.grounded ? 'answer not in the sources' : '')
  const bad = (q) => !!why(q)
  await ground(list)
  let wrong = list.filter(bad)
  const rejected = wrong.map((q) => `${q.question} (${why(q)})`)
  let retries = 0
  if (wrong.length) {
    retries = wrong.length
    const fix = (await ask(`${base}\n\nThese questions break the rules (a claim that is not in the transcript, or an answer that is not in the sources):\n- ${wrong.map((q) => q.question).join('\n- ')}\nWrite ${wrong.length} replacement question${wrong.length > 1 ? 's' : ''} that follow the rules.`, wrong.length)).data.questions
    await ground(fix)
    list = list.map((q) => (bad(q) ? fix.shift() || q : q))
    const spare = s.likelyQuestions.filter((x) => !list.some((q) => q.question === x) && !CLAIMS[lang].test(x))
    list = list.map((q) => (bad(q) && spare.length ? { basis: 'material', sentence: 0, question: spare.shift(), answer: '', keyPoint: 0, spare: true } : q)).filter((q) => !bad(q))
  }
  // Premise check: a question that takes for granted something no source says ("why is GPS more precise
  // than Galileo?") is rewritten without it. One call for the questions not built on the talk itself
  // (those rest on what the speaker said), judged against the sources.
  const toCheck = list.filter((q) => q.basis !== 'said')
  const check = !toCheck.length ? { data: { checks: [] } } : await models.json({
    system: `You check interview questions for false premises. ${inLang(lang)}`,
    user: `Sources: the talk, the material and the reference knowledge below.\n\n${talk ? `Talk:\n<<<\n${clip(talk, 2000)}\n>>>\n\n` : ''}Material and reference:\n<<<\n${[...context, ...ref].join('\n---\n') || '(none)'}\n>>>\n\nQuestions:\n${toCheck.map((q, i) => `${i + 1}. ${q.question}`).join('\n')}\n\nFor each question in order: assumes = the claim it takes for granted, in under 15 words, or "" if none; supported = true if the sources state or imply that claim, or it is common knowledge, false only if nothing supports it; question = the question unchanged if supported, else rewritten as an open question without the claim, on a point none of the other questions covers and that the sources answer, at most 25 words; answer = for a rewritten question, in one sentence, the fact from the sources that answers it, else "".`,
    schema: obj({ checks: arr(obj({ assumes: str(160), supported: { type: 'boolean' }, question: str(220), answer: str(260) }), toCheck.length, toCheck.length) }),
    predict: 150 + toCheck.length * 100
  })
  let rewritten = 0
  list = list.map((q) => {
    const i = toCheck.indexOf(q)
    const c = i >= 0 ? check.data.checks[i] : null
    if (!c || c.supported || !c.question.trim() || CLAIMS[lang].test(c.question)) return q
    rewritten++
    return { ...q, question: c.question.trim(), answer: c.answer || '', grounded: undefined }
  })
  await ground(list)
  // Two questions on the same point (often one rewritten onto another's topic): the later one is
  // swapped for a likely question that is far from all the others, by meaning (EmbeddingGemma).
  let swapped = 0
  const vecs = await models.embed(list.map((q) => q.question))
  const pool = s.likelyQuestions.filter((x) => !list.some((q) => q.question === x))
  const poolVecs = pool.length ? await models.embed(pool) : []
  const kept = []
  list = list.map((q, i) => {
    if (kept.every((k) => cosine(vecs[k], vecs[i]) < SAME_QUESTION)) { kept.push(i); return q }
    const j = poolVecs.findIndex((v, k) => v && kept.every((x) => cosine(vecs[x], v) < SAME_QUESTION) && !CLAIMS[lang].test(pool[k]))
    if (j < 0) { kept.push(i); return q }
    vecs[i] = poolVecs[j]; poolVecs[j] = null; kept.push(i); swapped++
    return { question: pool[j], basis: 'material', sentence: 0, answer: '', keyPoint: 0 }
  })
  return {
    list: list.map((q) => ({ question: q.question.trim(), basis: q.basis, said: q.basis === 'said' ? talkSents[q.sentence - 1] : null, expected: q.grounded ? q.answer.trim() : null, source: q.grounded ? q.source : null, keyPoint: q.keyPoint })),
    ms: ms(t), retries, rewritten, swapped, rejected
  }
}
// Words that put something in the speaker's mouth.
const CLAIMS = {
  en: /(?<![\p{L}'])(?:you|the talk|your talk|the presentation|your presentation|the speaker)(?:'ve| have| has)? (?:said|mentioned|highlighted|noted|claimed|stated|argued|explained|talked|described|pointed out|emphasi[sz]ed)(?![\p{L}])/iu,
  fr: /(?<![\p{L}'])(?:vous|l'exposé|votre exposé|la présentation|votre présentation|l'orateur)(?: avez| aviez| a)? (?:dit|mentionné|souligné|évoqué|expliqué|affirmé|parlé|indiqué|insisté|décrit|noté)(?![\p{L}])/iu
}
export const claimsSpeech = (lang, q) => CLAIMS[lang]?.test(q) ?? false

// "I don't know" and its kin: a follow-up on the same point would only repeat the question.
const DONT_KNOW = /(?<![\p{L}'])(i don'?t know|i do not know|no idea|not sure|i'?m not sure|i can'?t remember|je ne sais pas|aucune idée|je ne suis pas sûr)(?![\p{L}])/iu
export const saysDontKnow = (text) => DONT_KNOW.test(String(text || '')) && wordCount(text) < 14
// A follow-up that asks for a citation is an exam, not a Q&A.
const ASKS_CITATION = /\b(quote|cite|citation|sources?|references?|specific rule|exact wording|word for word)\b/i

// ---- one answer, live ----------------------------------------------------------------------------

/**
 * Judge one spoken answer fast enough to keep the Q&A live: four 1 to 5 scores, one note, and a
 * follow-up question when the first answer to a question is wrong, or thin on a point the sources
 * cover. Evidence comes first: what is missing (and where the sources say it), what is wrong.
 */
export async function assess ({ models, session, index, turn, first, expected, followUps = 1 }) {
  const { topic, lang } = session
  const qa = [`${turn.question} ${turn.answer}`]
  const [context, ref] = await Promise.all([retrieve(models, index, qa, 3, PRIO.live), search(models, index.knowledge, qa, 3, PRIO.live)])
  const excerpts = [...context, ...ref]
  const canFollow = !first
  const answers = first ? `${first.answer || ''} ${turn.answer || ''}` : turn.answer || ''
  const lines = [
    `Topic: ${topic}`,
    first ? `Question: ${first.question}\nFirst answer: ${first.answer || '(no answer)'}\nFollow-up question: ${turn.question}\nAnswer to the follow-up: ${turn.answer || '(no answer)'}` : `Question: ${turn.question}\nAnswer: ${turn.answer || '(no answer)'}`,
    expected ? `What a strong answer gives, from the sources: "${expected}"` : '',
    `Excerpts from the material and the coach's reference:\n<<<\n${excerpts.join('\n---\n') || '(none)'}\n>>>`,
    `First, missing: what a strong answer to ${first ? 'the follow-up' : 'this exact question'} needs that this answer lacks, in under 15 words (or "nothing"). Only count as missing what the excerpts state; never ask for data, a rate or a source they do not contain.`,
    'missingSource: the words of the excerpts that state the missing piece, copied exactly (6 to 20 words), or "".',
    'wrong: a statement in the answer that the excerpts contradict, copied exactly from the answer (4 to 15 words), or "" if nothing is contradicted. A simplification or a point the excerpts do not cover is not wrong.',
    `Then score ${first ? 'the whole answer (first answer and follow-up together)' : 'the answer'} from 1 to 5:`,
    '- relevance: it answers the question that was asked.',
    '- directness: the core of the answer comes in the first sentence or two.',
    '- completeness: it covers what a strong answer needs, as far as the excerpts go.',
    '- accuracy: what the answer states agrees with the excerpts (1 or 2 if you wrote a "wrong" statement; 3 if the excerpts say nothing on it).',
    'note: one sentence under 20 words to the speaker, in the second person: the main strength or the main gap.',
    canFollow
      ? 'followUp: if the answer contains a wrong statement, or misses a piece the excerpts state, one short natural follow-up (under 20 words) that gives the speaker a chance to correct or complete it, the way a listener would ask ("And what about the wild ones?"). Never ask to quote, cite or name a source or a rule. Do not repeat the original question. Otherwise an empty string.'
      : 'followUp: an empty string.'
  ].filter(Boolean)
  const r = await models.json({
    system: `You are a presentation coach listening to a live Q&A. You judge one answer quickly and fairly, for this audience: ${aud(session)} ${ASR_NOTE} ${inLang(lang)}`,
    user: lines.join('\n\n'),
    schema: obj({ missing: str(160), missingSource: str(260), wrong: str(200), relevance: of5, directness: of5, completeness: of5, accuracy: of5, note: str(200), followUp: str(200) }),
    predict: 300,
    prio: PRIO.live
  })
  const d = r.data
  const wrong = d.wrong.trim() ? verifyQuote(d.wrong, answers) : null
  const grounded = !!(d.missingSource.trim() && verifyQuote(d.missingSource, excerpts.join('\n')))
  if (wrong) d.accuracy = Math.min(d.accuracy, 2)
  // A follow-up only when it can help: the answer is wrong, or it missed something the sources state
  // and was not a fair answer anyway. Never after "I don't know", never asking for a citation.
  // Thin: off the question, or missing its core; a fair answer with one detail missing moves on.
  const thin = d.relevance <= 3 || d.completeness <= 2
  const follow = canFollow && followUps > 0 && !!turn.answer?.trim() && !saysDontKnow(turn.answer) && (!!wrong || (grounded && thin)) && !ASKS_CITATION.test(d.followUp)
  if (!follow) d.followUp = ''
  // An empty answer gets a firm score whatever the model says.
  if (!turn.answer?.trim()) Object.assign(d, { relevance: 1, directness: 1, completeness: 1, accuracy: 3 })
  return { ...d, wrong: wrong || '', grounded, followUp: d.followUp.trim(), ms: r.ms }
}

// ---- notes on each answer (written in the background while the Q&A goes on) ----------------------

/**
 * What the speaker should take from one question: what was good, what was wrong, what was missing,
 * and a stronger answer. Quotes are checked against the answer, corrections against the sources, and
 * a sentence of the stronger answer with a number found nowhere in the sources is dropped.
 */
export async function critique ({ models, session, index, question, expected, turns, prio = PRIO.background }) {
  const { topic, lang } = session
  const said = turns.map((t) => t.answer).filter(Boolean).join(' ')
  const qs = [question, ...turns.map((t) => `${t.question} ${t.answer || ''}`)]
  const [context, ref] = await Promise.all([retrieve(models, index, qs, 4, prio), search(models, index.knowledge, qs, 3, prio)])
  const excerpts = [...context, ...ref]
  const dialogue = turns.map((t) => `${t.kind === 'followup' ? 'Follow-up' : 'Question'}: ${t.question}\nAnswer: ${t.skipped ? '(skipped)' : t.answer || '(no answer)'}`).join('\n\n')
  const r = await models.json({
    system: `You are a presentation coach writing notes on one answer from a Q&A rehearsal, for this audience: ${aud(session)} ${ASR_NOTE} ${inLang(lang)}`,
    user: `Topic: ${topic}\n\n${dialogue}\n\n${expected ? `What a strong answer gives, from the sources: "${expected}"\n\n` : ''}Excerpts from the material and the coach's reference:\n<<<\n${excerpts.join('\n---\n') || '(none)'}\n>>>\n\nThe answers were written down by speech recognition: a word that makes no sense in its sentence is probably a mis-heard word that sounds alike ("white" for "wild", "there" for "their"). Read it as the speaker meant it and never build a point on it.\n\nWrite:\n- good: up to 3 things that actually help answer this question (a correct fact, a clear reason, a concrete example; a hedge such as "it depends" or a filler is never good), each a quote copied exactly from the speaker's answer, never from a question (4 to 15 words) and why it works (under 15 words). Empty if nothing.\n- wrong: up to 2 statements in the answer that the excerpts contradict: quote copied exactly from the speaker's answer (never from a question), correction (what is true, under 25 words), source (the words of the excerpts that show it, copied exactly). Empty if nothing is contradicted; a simplification is not wrong.\n- missing: up to 3 points that directly answer this question, that the excerpts state and the answer lacks: point (under 20 words) and source (the words of the excerpts that state it, copied exactly, 6 to 25 words). Empty if none. Nothing from outside the excerpts.\n- better: the answer the speaker could have given, 2 to 4 short spoken sentences in the first person, direct answer first, built from what they said that was right and from the excerpts. No number, name or fact that is not in the answer or the excerpts.`,
    schema: obj({ good: arr(obj({ quote: str(200), why: str(140) }), 0, 3), wrong: arr(obj({ quote: str(200), correction: str(220), source: str(260) }), 0, 2), missing: arr(obj({ point: str(180), source: str(300) }), 0, 3), better: str(700) }),
    predict: 700,
    prio
  })
  const d = r.data
  const allSources = excerpts.join('\n')
  const dropped = { good: 0, wrong: [], missing: 0, better: 0 }
  const good = d.good.map((g) => ({ quote: verifyQuote(g.quote, said), why: g.why })).filter((g) => g.quote || !++dropped.good)
  const wrong = []
  for (const w of d.wrong) {
    const quote = verifyQuote(w.quote, said)
    if (!quote) { dropped.wrong.push(`quote not in the answer: ${w.quote}`); continue }
    if (!verifyQuote(w.source, allSources)) { dropped.wrong.push(`source not in the excerpts: ${w.source}`); continue }
    // Checked again on its own, like the talk: a mis-heard word is not the speaker's mistake.
    const v = await checkStatement({ models, lang, quote, near: excerpts, prio })
    if (v.verdict === 'contradicts') wrong.push({ quote, correction: v.fix || w.correction }); else dropped.wrong.push(v.verdict)
  }
  // A missing point must be stated in the sources: the model's own memory is not evidence.
  // A missing point must be stated in the sources (its source is really there, says the same thing by
  // meaning, and every name and number of the point is in the sources): the model's memory is not evidence.
  const cands = d.missing.map((x) => ({ point: x.point.trim(), source: x.point.trim() && verifyQuote(x.source, allSources) })).filter((x) => x.source && namesOk(x.point, `${allSources}\n${topic}`) && numbersOk(x.point, allSources))
  const vec = cands.length ? await models.embed(cands.flatMap((x) => [x.point, x.source]), null, prio) : []
  const missing = cands.filter((x, i) => cosine(vec[2 * i], vec[2 * i + 1]) >= SUPPORTED).map((x) => x.point)
  dropped.missing = d.missing.length - missing.length
  const known = `${said}\n${allSources}\n${expected || ''}`
  const better = keepNames(keepNumbers(d.better, known), known)
  if (better.length < d.better.trim().length) dropped.better = d.better
  return { good, wrong, missing, better, dropped, ms: r.ms }
}

const wordsOf = (t) => new Set((String(t).toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) || []))
const namesIn = (sentence) => (sentence.match(/(?<=\S\s+)\p{Lu}[\p{L}\p{N}'-]*/gu) || []).filter((w) => w !== 'I').flatMap((w) => w.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
/** Drop the sentences of `text` that name something (a capitalised word inside a sentence) found nowhere in `sources`, as a whole word. */
export function keepNames (text, sources) {
  const src = wordsOf(sources)
  return String(text || '').split(/(?<=[.!?])\s+/).filter((sentence) => namesIn(sentence).every((w) => src.has(w))).join(' ').trim()
}
const STOP = new Set('that this with from they them their there what when where which while about into than then also only just more most must does have been were will would could should your yours very such some other each both either because before after over under between these those through its it\'s'.split(' '))
const namesOk = (point, all) => { const k = wordsOf(all); return namesIn(point).every((w) => k.has(w)) }
const numbersOk = (point, all) => (String(point).match(/\d+(?:[.,]\d+)?/g) || []).every((n) => String(all).includes(n))
/** Does `source` back `point`? Half of its content words are in the source, its numbers too, and its names are in `all` the sources. */
export function supports (source, point, all = source) {
  const src = wordsOf(source)
  const known = wordsOf(all)
  if (!namesIn(point).every((w) => known.has(w))) return false
  if (!(String(point).match(/\d+(?:[.,]\d+)?/g) || []).every((n) => String(source).includes(n))) return false
  const content = [...wordsOf(point)].filter((w) => w.length > 3 && !STOP.has(w))
  if (!content.length) return true
  const stem = (w) => w.replace(/(ing|ed|es|s)$/, '').replace(/(.)\1$/, '$1')
  const srcStems = new Set([...src].map(stem))
  return content.filter((w) => srcStems.has(stem(w))).length / content.length >= 0.5
}

/** Drop the sentences of `text` that carry a number found nowhere in `sources`. */
export function keepNumbers (text, sources) {
  const known = new Set((String(sources).match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(',', '.')))
  return String(text || '').split(/(?<=[.!?])\s+/).filter((s) => (s.match(/\d+(?:[.,]\d+)?/g) || []).every((n) => known.has(n.replace(',', '.')))).join(' ').trim()
}

/** One statement checked against the passages near it: contradicts, misheard, consistent or unsupported. */
async function checkStatement ({ models, lang, quote, near, prio }) {
  const v = await models.json({
    system: `You check one statement against the source material. ${inLang(lang)}`,
    user: `Material:\n<<<\n${near.join('\n---\n') || '(none)'}\n>>>\n\nStatement: "${quote}"\n\nThe statement was written down by a speech recognition model, so a word may be a mis-heard word that sounds alike ("ans" for "en", "for" for "four", "white" for "wild").\n\nverdict: "contradicts" only if the statement is false according to the material. "misheard" if it becomes right once one word is replaced by a word that sounds alike. "consistent" for a simplification, a rounded number or a correct consequence of the material. "unsupported" if the material says nothing about it. fix: if it contradicts, what the material says, under 25 words; else "".`,
    schema: obj({ verdict: { type: 'string', enum: ['misheard', 'contradicts', 'consistent', 'unsupported'] }, fix: str(200) }),
    predict: 120,
    prio
  })
  return v.data
}

// ---- transcript repair -----------------------------------------------------------------------------

/**
 * Fix what the speech model clearly mis-heard ("24 ans service" for "24 en service") before anything is
 * judged, so the speaker is never blamed for a transcription slip. Conservative on purpose: a fix is
 * kept only if the words appear in the transcript, the replacement is spelled close to them (sounds
 * alike), a single word keeps its first sound, and no word of the material is ever "fixed" ("AeroLux"
 * stays "AeroLux"); a real mistake by the speaker ("24 years" for "24 satellites") is too far apart.
 */
export async function repair ({ models, session, text, vocabulary = [], prio }) {
  if (wordCount(text) < 8) return { text, fixes: [], ms: 0 }
  const known = new Set([...vocabulary, ...(String(session.material?.text || '').slice(0, 300000).match(/[\p{L}\p{N}'-]+/gu) || [])].map((w) => w.toLowerCase()))
  const terms = (session.study?.keyPoints || []).map((k) => k.point).join('; ')
  // Framed as a dictation clean-up: correct near-misses TO these spellings, never insert them elsewhere.
  const vocab = vocabulary.length ? `\nTerms the speaker uses, which speech recognition often mis-hears: ${vocabulary.join(', ')}. Correct near-misses to these exact spellings; never insert one where the speaker did not say something close to it.` : ''
  const r = await models.json({
    system: `You proofread speech recognition output. ${inLang(session.lang)}`,
    user: `Topic: ${session.topic}\nKey ideas: ${terms}${vocab}\n\nTranscript:\n<<<\n${clip(text, 3000)}\n>>>\n\nList the words the speech recognition clearly mis-heard: one to four words that sound like other words which fit the sentence and the topic much better (for example "24 ans service" heard for "24 en service"). Never correct what the speaker actually said, even if it is false or clumsy, and never change a name or term spelled as in the terms above. heard: the words copied exactly from the transcript; meant: the corrected words. An empty list when nothing is clearly mis-heard.`,
    schema: obj({ fixes: arr(obj({ heard: str(80), meant: str(80) }), 0, 8) }),
    predict: 300,
    prio
  })
  let out = text
  const fixes = []
  for (const f of r.data.fixes) {
    const heard = f.heard.trim(); const meant = f.meant.trim()
    const hw = heard.split(/\s+/); const mw = meant.split(/\s+/)
    // Spelled close (sounds alike); a little further when the result is the material's own wording
    // ("white cells" heard for "wide cells", in a talk whose material says "wide cells").
    const ofMaterial = mw.every((w) => known.has(w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()))
    if (!heard || !meant || heard === meant || !out.includes(heard) || soundGap(heard, meant) > (ofMaterial ? 0.62 : 0.45)) continue
    // Words of the material and its terms are right by definition: "AeroLux" is never "Aero Lux".
    if (hw.some((w) => known.has(w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()))) continue
    // One word for another: the first sound is the most reliably heard ("macks" is not "stacks").
    if (hw.length === 1 && mw.length === 1 && letters(heard).length > 3 && letters(heard)[0] !== letters(meant)[0]) continue
    out = out.split(heard).join(meant)
    fixes.push({ heard, meant })
  }
  return { text: out, fixes, ms: r.ms }
}
export const applyFixes = (text, fixes) => fixes.reduce((t, f) => t.split(f.heard).join(f.meant), String(text || ''))
const letters = (x) => x.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]/g, '')
function soundGap (a, b) {
  const x = letters(a); const y = letters(b)
  const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)])
  for (let j = 1; j <= y.length; j++) d[0][j] = j
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
  return d[x.length][y.length] / Math.max(1, x.length, y.length)
}

// ---- the review --------------------------------------------------------------------------------

/** Grade the talk: key-point coverage, content, structure, clarity, accuracy issues; every quote checked. */
export async function gradeTalk ({ models, session, index, prio }) {
  const { topic, lang, study: s, presentation: p } = session
  const transcript = p.transcript
  const segs = p.segments.map((x) => x.text).filter(Boolean)
  const [context, segVecs] = await Promise.all([
    retrieve(models, index, segs.length ? segs : [transcript], 6, prio).then(async (m) => [...m, ...await search(models, index.knowledge, segs.length ? segs : [transcript], 3, prio)]),
    segs.length ? models.embed(segs, null, prio) : Promise.resolve([])
  ])
  const kp = s.keyPoints.map((k, i) => `p${i + 1}: ${k.point} (${k.detail})`).join('\n')
  const slides = session.slides?.pages?.length ? `\n\nThe speaker showed ${session.slides.pages.length} slides. What each says:\n${session.slides.pages.map((x, i) => `Slide ${i + 1}: ${clip(String(x).replace(/\s+/g, ' '), 40)}`).join('\n')}` : ''
  // Evidence before scores: the model copies what it judges first, then scores it (the order of the
  // fields is the order it writes them in).
  const crit = obj({ quote: str(300), comment: str(220), score: of10 })
  const r = await models.json({
    system: `You are a demanding but fair presentation coach. You grade a talk from its transcript, from evidence only, for this audience: ${aud(session)} Clarity means clear for this audience. ${ASR_NOTE} ${inLang(lang)}`,
    user: `Topic: ${topic}\nTarget length: ${fmtMin(session.targetSec)}. Actual: ${fmtSec(p.metrics.durationSec)}.\n\nKey points of the brief:\n${kp}${slides}\n\nExcerpts from the material and the coach's reference:\n<<<\n${context.join('\n---\n') || '(none: the brief comes from general knowledge)'}\n>>>\n\nThe talk (transcript):\n<<<\n${clip(transcript, 3000)}\n>>>\n\nGrade it. Every quote is 5 to 15 consecutive words copied exactly from the transcript.\n- keyPoints: for each key point p1, p2, ... judged on its own, a quote where the talk states that exact point (or "" if the talk never does), then status "covered" (stated with its substance), "partial" (mentioned, substance missing) or "missed".\n- outline: opening = quote of the first sentence; announcesPlan = true if the opening says what the talk will cover; signposts = up to 4 quotes where the speaker marks a new part ("first", "second", "to sum up"); closing = quote of the last sentence before any thanks; closingSummarises = true if the end sums up or lands a takeaway.\n- content (substance, correctness, examples and numbers), structure (judge it from the outline you just wrote) and clarity (plain words, concrete examples, one idea per sentence): a quote that best shows why, a comment of one sentence under 25 words in the second person, then a score from 1 to 10.\n- accuracyIssues: up to 3 statements in the talk that contradict the material: quote and issue (what the material says, under 25 words). Empty if none. Only flag a statement that clearly contradicts the material. A simplification, a rounded number or a correct consequence of the material is not an issue, and leaving a point out is not an issue either.`,
    schema: obj({
      keyPoints: obj(Object.fromEntries(s.keyPoints.map((_, i) => [`p${i + 1}`, obj({ quote: str(300), status: { type: 'string', enum: ['covered', 'partial', 'missed'] } })]))),
      outline: obj({ opening: str(300), announcesPlan: { type: 'boolean' }, signposts: arr(str(200), 0, 4), closing: str(300), closingSummarises: { type: 'boolean' } }),
      content: crit,
      structure: crit,
      clarity: crit,
      accuracyIssues: arr(obj({ quote: str(300), issue: str(400) }), 0, 3)
    }),
    predict: 1700,
    prio
  })
  const d = r.data
  // Coverage evidence: the model's quote if it is really in the transcript, else the passage of the talk
  // closest in meaning to the key point (EmbeddingGemma), if it is close enough.
  const keyPoints = s.keyPoints.map((k, i) => {
    const m = d.keyPoints[`p${i + 1}`] || { status: 'missed', quote: '' }
    let quote = m.status !== 'missed' ? verifyQuote(m.quote, transcript) : null
    let sim = 0; let best = -1
    segVecs.forEach((v, j) => { const c = cosine(v, index.keyPointVectors?.[i] || v); if (c > sim) { sim = c; best = j } })
    if (!quote && m.status !== 'missed' && best >= 0 && sim >= 0.6) quote = clipWords(segs[best], 22)
    return { point: k.point, detail: k.detail, status: m.status, quote, similarity: +sim.toFixed(2) }
  })
  const fix = (c) => ({ score: c.score, comment: c.comment, quote: verifyQuote(c.quote, transcript) })
  // Each flagged statement is checked again on its own against the material: a 9B model flags correct
  // simplifications when it judges the whole talk at once, and gets them right when asked one by one.
  const issues = []
  for (const x of d.accuracyIssues) {
    const quote = verifyQuote(x.quote, transcript)
    if (!quote) continue
    const near = [...await retrieve(models, index, [quote], 3, prio), ...await search(models, index.knowledge, [quote], 2, prio)]
    const v = await checkStatement({ models, lang, quote, near, prio })
    if (v.verdict === 'contradicts') issues.push({ quote, issue: v.fix || x.issue })
  }
  const o = d.outline
  const outline = { opening: verifyQuote(o.opening, transcript), announcesPlan: o.announcesPlan, signposts: o.signposts.map((x) => verifyQuote(x, transcript)).filter(Boolean), closing: verifyQuote(o.closing, transcript), closingSummarises: o.closingSummarises }
  return { keyPoints, outline, content: fix(d.content), structure: fix(d.structure), clarity: fix(d.clarity), accuracyIssues: issues, ms: r.ms }
}

/**
 * The takeaway: a one-line verdict, the improvements for the talk and for the Q&A apart, and what the
 * coach says out loud at the end of the call (the score, the strongest part, two things to work on).
 */
export async function advise ({ models, session, review }) {
  const { lang, topic } = session
  const facts = []
  const t = review.talk
  if (t) {
    if (t.outline) facts.push(`Talk outline: the opening ${t.outline.announcesPlan ? 'announces' : 'does not announce'} the plan; ${t.outline.signposts.length} signposts; the ending ${t.outline.closingSummarises ? 'sums up' : 'does not sum up'}${t.outline.closing ? ` ("${t.outline.closing}")` : ''}.`)
    facts.push(`Talk scores (1 to 10): content ${t.content.score} (${t.content.comment}), structure ${t.structure.score} (${t.structure.comment}), clarity ${t.clarity.score} (${t.clarity.comment}).`)
    const missed = t.keyPoints.filter((k) => k.status !== 'covered').map((k) => `${k.point} (${k.status})`)
    if (missed.length) facts.push(`Key points not fully covered in the talk: ${missed.join('; ')}.`)
    if (t.accuracyIssues.length) facts.push(`Accuracy issues in the talk: ${t.accuracyIssues.map((x) => `"${x.quote}": ${x.issue}`).join('; ')}.`)
    if (t.slides?.length) facts.push(`Time per slide: ${t.slides.map((x) => `slide ${x.page} ${Math.round(x.sec)} s`).join(', ')}.`)
  }
  for (const [name, m] of Object.entries(review.delivery)) {
    if (!m) continue
    // The length verdict is written in code: a 9B model reads "1:08 for a 2:00 target" as too long.
    const gap = m.targetSec ? Math.round(m.durationSec - m.targetSec) : 0
    const length = !m.targetSec ? '' : Math.abs(gap) <= m.targetSec * 0.15 ? ` for a ${fmtSec(m.targetSec)} target (on target)` : ` for a ${fmtSec(m.targetSec)} target: ${Math.abs(gap)} s ${gap < 0 ? 'too short, add content' : 'too long, cut'}`
    const pace = m.wpm < m.pace[0] ? ' (too slow)' : m.wpm > m.pace[1] ? ' (too fast)' : ' (in range)'
    facts.push(`Delivery in the ${name}: ${m.wpm} words per minute${pace} (comfortable: ${m.pace[0]} to ${m.pace[1]}), ${m.fillers} filler words (${m.fillersPerMin} a minute${m.fillerCounts.length ? `: ${m.fillerCounts.map(([w, c]) => `"${w}" x${c}`).join(', ')}` : ''}), ${m.longPauses} pauses of 2 s or more, ${fmtSec(m.durationSec)} long${length}.`)
  }
  for (const q of review.answers) {
    const notes = q.notes ? ` Wrong: ${q.notes.wrong.map((w) => `"${w.quote}" (${w.correction})`).join('; ') || 'nothing'}. Missing: ${q.notes.missing.join('; ') || 'nothing'}.` : ''
    facts.push(`Q&A question "${q.question}": relevance ${q.relevance}/5, directness ${q.directness}/5, completeness ${q.completeness}/5, accuracy ${q.accuracy}/5. ${q.note}${notes}`)
  }
  const crit = review.criteria.map((c) => `${c.key} ${c.score}`).join(', ')
  const imp = (min, max) => arr(obj({ title: str(80), how: str(300) }), min, max)
  const r = await models.json({
    system: `You are a presentation coach writing the takeaway for the speaker after a rehearsal. ${aud(session)} ${inLang(lang)}`,
    user: `Topic: ${topic}\nOverall score: ${review.overall} out of 100 (${crit}).\n\nWhat the rehearsal showed:\n- ${facts.join('\n- ')}\n\nWrite:\n- headline: the honest overall verdict in one sentence under 20 words.\n${t ? '- talk: 3 to 5 improvements for the talk, most valuable first.\n' : ''}${review.answers.length ? '- qa: 2 to 4 improvements for the answers in the Q&A, most valuable first.\n' : ''}In each improvement, "title" is an instruction under 7 words; "how" says concretely what to say or do differently next time, in one or two sentences under 35 words, using the speaker's own material or words.\n- spoken: what you say out loud to close the call, 50 to 80 words, in a warm, direct spoken voice, second person: the overall score, the strongest part, the two things to work on first, then that you will now go through the details together on a few slides. No lists, and no number other than the score.\nBase everything on the facts above, and only on real weaknesses: a measure already inside its comfortable range or target (pace, fillers, pauses, length) needs no improvement. Use only numbers that appear in the facts above or in these excerpts, never an invented one, not even as an example.${review.excerpts?.length ? `\n\nExcerpts from the material and the coach's knowledge:\n<<<\n${review.excerpts.join('\n---\n')}\n>>>` : ''}`,
    schema: obj({ headline: str(220), ...(t ? { talk: imp(3, 5) } : {}), ...(review.answers.length ? { qa: imp(2, 4) } : {}), spoken: str(600) }),
    predict: 1100,
    temp: 0.3
  })
  return { ...r.data, talk: r.data.talk || [], qa: r.data.qa || [], ms: r.ms }
}

// ---- helpers -----------------------------------------------------------------------------------

/** The `k` passages of the material closest to any of the queries. */
export const retrieve = (models, index, queries, k, prio) => search(models, index, queries, k, prio)
/** The `k` passages of one index (material or knowledge) closest to any of the queries. */
export async function search (models, index, queries, k, prio) {
  if (!index?.passages?.length || !queries.length) return []
  const qv = await models.embed(queries.filter(Boolean).slice(0, 24), null, prio)
  const scored = index.passages.map((p, i) => ({ p, i, s: Math.max(...qv.map((q) => cosine(q, index.vectors[i]))) }))
  return scored.sort((a, b) => b.s - a.s).slice(0, k).sort((a, b) => a.i - b.i).map((x) => x.p)
}

export { topicTerms }
const ms = (t) => Math.round(performance.now() - t)
const clip = (s, maxWords) => { const w = String(s).split(/\s+/); return w.length <= maxWords ? s : `${w.slice(0, maxWords).join(' ')} [...]` }
const clipWords = (s, n) => { const w = String(s).split(/\s+/); return w.length <= n ? s : `${w.slice(0, n).join(' ')}...` }
export const fmtSec = (s) => { const r = Math.round(s); return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}` }
const fmtMin = (s) => (s % 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${s / 60} min`)
