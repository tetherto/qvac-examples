// Delivery, measured from the audio and the transcript, never guessed by a model: pace, filler words,
// long pauses, length against the target. Each number turns into a 0 to 100 sub-score with a fixed rule
// so two takes can be compared.

// Filler words and verbal tics. TranscribePsy mostly drops pure hesitation sounds ("um", "euh"), so
// those are counted when it does write them, and the word tics carry most of the count.
const FILLERS = {
  en: ['um', 'umm', 'uh', 'uhm', 'er', 'erm', 'ah', 'hmm', 'you know', 'i mean', 'basically', 'actually', 'literally', 'kind of', 'sort of', 'like,', 'so yeah', 'you see', 'right\\?'],
  fr: ['euh', 'heu', 'hum', 'bah', 'ben', 'genre', 'en fait', 'du coup', 'voilà', 'tu vois', 'vous voyez', 'disons', 'bref', 'quoi[,.]', 'en gros', 'enfin bref']
}
const RX = Object.fromEntries(Object.entries(FILLERS).map(([lang, list]) => [lang, new RegExp(`(?<![\\p{L}'])(${list.join('|')})(?![\\p{L}])`, 'giu')]))

/** Every filler in `text`: [{word, index}]. */
export function fillers (text, lang) {
  const out = []
  for (const m of String(text || '').matchAll(RX[lang] || RX.en)) out.push({ word: m[1].toLowerCase().replace(/[,.?\\]/g, ''), index: m.index, length: m[1].replace(/[,.?]$/, '').length })
  return out
}

export const words = (text) => (String(text || '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length

// Comfortable spoken pace for a talk, in words per minute. French runs a little faster than English.
const PACE = { en: [120, 160], fr: [130, 175] }
const LONG_PAUSE = 2 // seconds

/** All delivery numbers for one take (a presentation, or the answers of a Q&A put together). */
export function measure ({ text, analysis, lang, targetSec = 0 }) {
  const w = words(text)
  const span = Math.max(1, analysis.speechSpanSec)
  const wpm = Math.round(w / (span / 60))
  const f = fillers(text, lang)
  const counts = {}
  for (const x of f) counts[x.word] = (counts[x.word] || 0) + 1
  const minutes = span / 60
  const longPauses = analysis.pauses.filter((p) => p.sec >= LONG_PAUSE)
  return {
    words: w,
    durationSec: analysis.durationSec,
    speakingSec: +span.toFixed(1),
    wpm,
    fillers: f.length,
    fillersPerMin: +(f.length / Math.max(0.25, minutes)).toFixed(1),
    fillerCounts: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6),
    longPauses: longPauses.length,
    longestPauseSec: +Math.max(0, ...analysis.pauses.map((p) => p.sec)).toFixed(1),
    targetSec,
    pace: PACE[lang] || PACE.en
  }
}

/** 0 to 100 per part of delivery, and the mean. The rules are in the README. */
export function score (m, { withTarget = true } = {}) {
  const [lo, hi] = m.pace
  // Pace: full marks inside the comfortable band, minus 1.5 points per word per minute outside it.
  const pace = clamp(100 - 1.5 * Math.max(0, lo - m.wpm, m.wpm - hi))
  // Fillers: up to 2 a minute is normal speech; each extra one a minute costs 12 points.
  const fill = clamp(100 - 12 * Math.max(0, m.fillersPerMin - 2))
  // Long pauses (2 s or more): one a minute is fine for emphasis; each extra one a minute costs 20.
  const perMin = m.longPauses / Math.max(0.5, m.speakingSec / 60)
  const pause = clamp(100 - 20 * Math.max(0, perMin - 1))
  const parts = { pace, fillers: fill, pauses: pause }
  if (withTarget && m.targetSec > 0) {
    // Length: within 15% of the target is full marks; beyond that, 2 points per percent off.
    const off = Math.abs(m.durationSec - m.targetSec) / m.targetSec * 100
    parts.length = clamp(100 - 2 * Math.max(0, off - 15))
  }
  const vals = Object.values(parts)
  return { ...parts, total: Math.round(vals.reduce((s, v) => s + v, 0) / vals.length) }
}

const clamp = (v) => Math.round(Math.max(0, Math.min(100, v)))
