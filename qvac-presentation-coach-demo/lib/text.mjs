// Text helpers: read the files people bring (txt, md, pdf), cut material into passages for the index
// and sections for the study step, and check that a quote a model gives is really in the transcript.
import pdf from 'pdf-parse/lib/pdf-parse.js'

export const MAX_FILE_BYTES = 25 * 1024 * 1024

/** Plain text from an uploaded file. */
export async function extract (name, buf) {
  const ext = String(name).toLowerCase().split('.').pop()
  if (ext === 'pdf') {
    // A standalone copy: pdf.js reads the underlying ArrayBuffer, and Node pools small Buffers.
    const out = await pdf(new Uint8Array(buf))
    return tidy(out.text)
  }
  if (ext === 'md' || ext === 'markdown') return tidy(stripMarkdown(buf.toString('utf8')))
  if (ext === 'txt' || ext === 'text') return tidy(buf.toString('utf8'))
  throw new Error('Use a .txt, .md or .pdf file')
}

/**
 * A PDF page by page: the text of each page and whether the pages are landscape (a slide deck). The
 * page text lets the coach know what each slide says; the shape decides whether the call shows it.
 */
export async function pdfPages (buf) {
  const pages = []
  let landscape = 0
  await pdf(new Uint8Array(buf), {
    pagerender: async (page) => {
      const [x0, y0, x1, y1] = page.view || [0, 0, 1, 1]
      const rot = (page.rotate || 0) % 180 !== 0
      const wide = rot ? (y1 - y0) > (x1 - x0) : (x1 - x0) > (y1 - y0)
      if (wide) landscape++
      const tc = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
      let last = null; let text = ''
      // As pdf-parse's own reader: items on one line are joined as they are, a new line starts a line.
      for (const item of tc.items) { if (last != null && last !== item.transform[5]) text += '\n'; text += item.str; last = item.transform[5] }
      pages[page.pageIndex] = tidy(text)
      return ''
    }
  })
  const list = Array.from(pages, (t) => t || '')
  return { pages: list, count: list.length, deck: list.length >= 2 && landscape >= list.length * 0.6 }
}

function stripMarkdown (s) {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '- ')
    .replace(/[*_`>]{1,3}/g, '')
}

export function tidy (s) {
  return String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/-\n(?=\p{Ll})/gu, '').replace(/\n{3,}/g, '\n\n').trim()
}

export const wordCount = (s) => (String(s || '').match(/\S+/g) || []).length

/** Sentences, keeping their order. Works for text with or without punctuation (long runs are cut). */
export function sentences (text, maxWords = 40) {
  const parts = String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?…])\s+(?=[\p{Lu}\p{N}"«(])/u)
  const out = []
  for (const p of parts) {
    const w = p.split(' ')
    for (let i = 0; i < w.length; i += maxWords) out.push(w.slice(i, i + maxWords).join(' ').trim())
  }
  return out.filter(Boolean)
}

/** Passages of about `size` words for the embedding index, cut on sentence ends, with one sentence of overlap. */
export function passages (text, size = 110) {
  const out = []
  for (const para of String(text).split(/\n\s*\n/)) {
    const s = sentences(para)
    let cur = []
    let n = 0
    for (const x of s) {
      cur.push(x); n += wordCount(x)
      if (n >= size) { out.push(cur.join(' ')); cur = cur.length > 1 ? [cur.at(-1)] : []; n = wordCount(cur.join(' ')) }
    }
    if (cur.length && (n >= 12 || !out.length)) out.push(cur.join(' '))
    else if (cur.length) out[out.length - 1] += ' ' + cur.join(' ')
  }
  // Merge passages that came out tiny (headings alone).
  const merged = []
  for (const p of out) {
    if (merged.length && wordCount(merged.at(-1)) < 25) merged[merged.length - 1] += ' ' + p
    else merged.push(p)
  }
  return merged.filter((p) => wordCount(p) >= 3)
}

/** Sections of about `size` words for the study step, made of whole passages. */
export function sections (pass, size = 900) {
  const out = []
  let cur = []
  let n = 0
  for (const p of pass) {
    cur.push(p); n += wordCount(p)
    if (n >= size) { out.push(cur.join('\n')); cur = []; n = 0 }
  }
  if (cur.length) {
    if (out.length && n < size * 0.3) out[out.length - 1] += '\n' + cur.join('\n')
    else out.push(cur.join('\n'))
  }
  return out
}

/** At most `max` items spread evenly over the list (first and last kept). */
export function spread (list, max) {
  if (list.length <= max) return list.map((x, i) => [x, i])
  return Array.from({ length: max }, (_, k) => { const i = Math.round((k * (list.length - 1)) / (max - 1)); return [list[i], i] })
}

// Apostrophes join ("it's" is one word, "its"), other punctuation separates.
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/['\u2019]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()

/**
 * The quote as it appears in the transcript, or null. A model's quote is kept only if its words are
 * really there in that order (exactly, or 85% of its words inside one stretch of the same length).
 * Returns the transcript's own wording, so what is shown is always what was said.
 */
export function verifyQuote (quote, transcript) {
  const q = norm(quote).split(' ').filter(Boolean)
  if (q.length < 3) return null
  const raw = String(transcript || '').split(/\s+/).filter(Boolean)
  const t = raw.map((w) => norm(w))
  const want = q.join(' ')
  let best = { score: 0, at: -1, len: q.length }
  for (let i = 0; i < t.length; i++) {
    for (const len of [q.length - 1, q.length, q.length + 1]) {
      if (len < 3 || i + len > t.length) continue
      const win = t.slice(i, i + len)
      if (win.join(' ') === want) return raw.slice(i, i + len).join(' ')
      const set = new Map()
      for (const w of win) set.set(w, (set.get(w) || 0) + 1)
      let hit = 0
      for (const w of q) if (set.get(w) > 0) { hit++; set.set(w, set.get(w) - 1) }
      const score = hit / q.length
      if (score > best.score) best = { score, at: i, len }
    }
  }
  if (best.score >= 0.85) return raw.slice(best.at, best.at + best.len).join(' ').replace(/^[^\p{L}\p{N}"«]+|[,;:]+$/gu, '')
  return null
}

export const cosine = (x, y) => {
  let d = 0; let nx = 0; let ny = 0
  for (let i = 0; i < x.length; i++) { d += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i] }
  return d / (Math.sqrt(nx * ny) || 1)
}
