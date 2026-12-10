// Fast checks of the parts that need no model: audio analysis, delivery numbers, quote checking.
// Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { analyse, pieces, encodeWav, decodeWav, RATE } from '../lib/audio.mjs'
import { fillers, measure, score } from '../lib/delivery.mjs'
import { verifyQuote, passages, sentences } from '../lib/text.mjs'
import { applyFixes } from '../lib/coach.mjs'
import { clean } from '../lib/models.mjs'

const tone = (spans, total) => {
  const pcm = new Float32Array(RATE * total)
  for (let i = 0; i < pcm.length; i++) { const t = i / RATE; pcm[i] = spans.some(([a, b]) => t > a && t < b) ? Math.sin(i / 5) * 0.3 : 0.0005 * Math.sin(i) }
  return pcm
}

test('finds speech, pauses and cuts a long pause into its own boundary', () => {
  const a = analyse(tone([[0.5, 4], [6.2, 12], [12.5, 29]], 30))
  assert.equal(a.voiced.length, 3)
  assert.ok(a.pauses.some((p) => p.sec > 2 && p.sec < 2.4))
  const cuts = pieces(a).map((p) => p.end)
  assert.ok(cuts.some((c) => c > 4.5 && c < 6), 'a cut falls inside the 2 s pause')
  assert.ok(pieces(a).every((p) => p.end - p.start <= 24))
})

test('WAV round trip keeps length and resamples 44.1 kHz to 16 kHz', () => {
  const pcm = tone([[0.1, 0.9]], 1)
  assert.equal(decodeWav(encodeWav(pcm)).length, pcm.length)
  const x = decodeWav(encodeWav(new Float32Array(44100), 44100))
  assert.ok(Math.abs(x.length - 16000) <= 1)
})

test('counts fillers in English and French, not lookalike words', () => {
  assert.deepEqual(fillers('So, basically you know it works. I mean, um, yes.', 'en').map((f) => f.word), ['basically', 'you know', 'i mean', 'um'])
  assert.deepEqual(fillers('En fait, du coup, euh, voilà. Le fait est clair.', 'fr').map((f) => f.word), ['en fait', 'du coup', 'euh', 'voilà'])
  assert.equal(fillers('The umbrella is actually red', 'en').length, 1) // "um" inside a word does not count
})

test('delivery scores follow the fixed rules', () => {
  const analysis = { durationSec: 120, speechSpanSec: 120, pauses: [{ sec: 2.5 }] }
  const m = measure({ text: Array(280).fill('word').join(' '), analysis, lang: 'en', targetSec: 120 })
  assert.equal(m.wpm, 140)
  assert.equal(score(m).total, 100)
  const fast = measure({ text: Array(400).fill('word').join(' '), analysis, lang: 'en', targetSec: 120 })
  assert.equal(score(fast).pace, 40) // 200 wpm is 40 over the band: 100 - 1.5 * 40
})

test('a quote is kept only if it is really in the transcript', () => {
  const t = 'So, to sum up, a heat pump moves heat instead of making it, and that is why it uses less.'
  assert.equal(verifyQuote('a heat pump moves heat instead of making it', t), 'a heat pump moves heat instead of making it,')
  assert.ok(verifyQuote('A heat pump moves heat instead of making it.', t)) // punctuation and case do not matter
  assert.equal(verifyQuote('a heat pump burns gas to make heat for you', t), null)
})

test('text helpers: sentences without punctuation are still cut, passages are made', () => {
  assert.ok(sentences(Array(100).fill('mot').join(' ')).length >= 3)
  assert.ok(passages('One. Two. ' + Array(300).fill('word').join(' ') + '.').length >= 2)
})

test('transcript fixes and model output cleaning', () => {
  assert.equal(applyFixes('il en faut au moins 24 ans service', [{ heard: '24 ans service', meant: '24 en service' }]), 'il en faut au moins 24 en service')
  assert.equal(clean({ a: ['10 km sans校 dérive'] }).a[0], '10 km sans dérive')
})

test('vocabulary is corrected in code, punctuation may not change words', async () => {
  const { vocabularyOf, applyVocabulary, sameWords, needsPunctuation } = await import('../lib/transcript.mjs')
  const terms = vocabularyOf('Combined with Galileo and GLONASS, the GPS fix improves.')
  assert.deepEqual(terms.sort(), ['GLONASS', 'GPS', 'Galileo'].sort())
  assert.equal(applyVocabulary('galileo and glonas with gps', terms), 'Galileo and GLONASS with GPS')
  assert.equal(applyVocabulary('I forgot the gallery', terms), 'I forgot the gallery')
  assert.ok(sameWords('alors en fait le gps', 'Alors, en fait, le GPS.'))
  assert.ok(!sameWords('alors en fait le gps', 'Alors, le GPS.'))
  assert.ok(needsPunctuation('alors aujourd hui je vais vous parler de l IA local en fait quand le modèle tourne'))
})

test('questions that put words in the speaker mouth are caught', async () => {
  const { claimsSpeech } = await import('../lib/coach.mjs')
  assert.ok(claimsSpeech('en', 'The talk noted efficiency drops in cold weather, but what trade-offs exist?'))
  assert.ok(claimsSpeech('en', 'You mentioned a COP of 3 to 4; does it hold in winter?'))
  assert.ok(claimsSpeech('fr', "Vous avez mentionné quatre satellites, pourquoi pas trois ?"))
  assert.ok(claimsSpeech('fr', "L'exposé a évoqué la relativité : quel est l'effet ?"))
  assert.ok(!claimsSpeech('en', 'How does a heat pump work below freezing?'))
})

test('a transcript piece in capitals comes back in sentence case', async () => {
  const { sentenceCase } = await import('../lib/models.mjs')
  assert.equal(sentenceCase('BASICALLY IT MOVES HEAT. I THINK SO'), 'Basically it moves heat. I think so')
  assert.equal(sentenceCase('The COP is three'), 'The COP is three')
})

test('a repetition loop from the speech model is kept once', async () => {
  const { dropLoops } = await import('../lib/models.mjs')
  assert.equal(dropLoops('and the compressor maybe the case of the case of the case of the case of the case'), 'and the compressor maybe the case of the case')
  assert.equal(dropLoops('it works, it works. Fine.'), 'it works, it works. Fine.')
})

test('joints between pieces: the model says continue or new, the code sets punctuation and capitals', async () => {
  const { fixJoints } = await import('../lib/transcript.mjs')
  const models = { json: async ({ user }) => ({ data: { joints: user.split('\n').map((l) => (/\| (usually|and you)/i.test(l) ? 'new' : 'continues')) } }) }
  const pieces = ['Today I talk about the AeroLux drone. Every battery gives plus 50%.', 'Range to the drone and you cannot fly it in the rain', 'Usually this model is very good for filming and', 'Big studios fly thousands of hours. The range is around 90', 'And you cannot charge it in flight.']
  const r = await fixJoints(models, 'en', pieces, { names: ['AeroLux'] })
  assert.equal(r.texts[0], 'Today I talk about the AeroLux drone. Every battery gives plus 50%')
  assert.ok(r.texts[1].startsWith('range to the drone'))
  assert.ok(r.texts[1].endsWith('in the rain.'))
  assert.ok(r.texts[3].startsWith('big studios'))
  assert.ok(r.texts[3].endsWith('around 90.'))
  assert.equal(r.changed, 4)
})

test('phantom words and answers with too little speech', async () => {
  const { isPhantom, tooLittleSpeech } = await import('../lib/transcript.mjs')
  assert.ok(isPhantom('You', 0.7))
  assert.ok(!isPhantom('You', 2.5))
  assert.ok(!isPhantom('Yes, the trainers.', 0.9))
  assert.ok(tooLittleSpeech('You', 0.09))
  assert.ok(tooLittleSpeech('', 3))
  assert.ok(!tooLittleSpeech('No.', 1.2))
  assert.ok(!tooLittleSpeech('Only the trainers get the boost.', 0.6))
})

test('notes keep only numbers and names found in the sources', async () => {
  const { keepNumbers, keepNames, saysDontKnow } = await import('../lib/coach.mjs')
  const src = 'A heat pump has a coefficient of performance of three to four, 3 to 4. The Northgate valve is banned.'
  assert.equal(keepNumbers('It reaches 3 to 4. It saves 60% a year.', src), 'It reaches 3 to 4.')
  assert.equal(keepNames('Plan around the Gate route. The Northgate valve is banned.', src), 'The Northgate valve is banned.', 'Gate is not a word of the sources, only part of Northgate')
  assert.ok(saysDontKnow("I don't know."))
  assert.ok(!saysDontKnow("I don't know the exact figure, but it moves heat from outside air into the house, which is why it needs a third of the power."))
})

test('quotes with apostrophes are found', () => {
  assert.equal(verifyQuote("it's only the trainers because", "Yeah, it's only the trainers because then it would"), "it's only the trainers because")
})

test('headings in capitals give no vocabulary (slide kickers are not acronyms)', async () => {
  const { vocabularyOf, applyVocabulary } = await import('../lib/transcript.mjs')
  const v = vocabularyOf('THE IDEA\nNo fuel is burned\nHOW IT WORKS\nEFFICIENCY\nA COP of 3 to 4, with GPS and the AeroLux drone.')
  assert.ok(!v.includes('HOW') && !v.includes('EFFICIENCY'))
  assert.equal(applyVocabulary('how it is so efficient, a cop of three on the aerolux run', v), 'how it is so efficient, a COP of three on the AeroLux run')
})

test('a piece that ends on "and" or "a good" always goes on', async () => {
  const { fixJoints } = await import('../lib/transcript.mjs')
  const models = { json: async ({ user }) => ({ data: { joints: user.split('\n').map(() => 'new') } }) }
  const r = await fixJoints(models, 'en', ['very good for filming and', 'Big studios fly thousands of hours.', 'that has a good', 'Battery ideally charged'])
  assert.equal(r.texts[0], 'very good for filming and')
  assert.ok(r.texts[1].startsWith('big studios') && r.texts[1].endsWith('hours.'))
  assert.equal(r.texts[3], 'battery ideally charged')
})

test('model text loses long dashes', async () => {
  const { clean } = await import('../lib/models.mjs')
  assert.equal(clean('models of 1\u20134B parameters'), 'models of 1 to 4B parameters')
  assert.equal(clean('fast \u2014 and private'), 'fast, and private')
  assert.deepEqual(clean({ q: ['3\u20134 kWh'] }), { q: ['3 to 4 kWh'] })
})

