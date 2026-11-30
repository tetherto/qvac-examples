// Web research for the coach, through the Wikipedia API (MediaWiki), which welcomes programs that say
// who they are. Search result pages of web search engines are not scraped: their terms forbid it. The
// only thing that leaves the machine is the search query (written from the topic) and the article
// requests; the speaker's material, voice and answers never do. The app sends a User-Agent that names it
// and points to its source, as the Wikimedia User-Agent policy asks, and an answer of 403 or 429 (too
// many requests) pauses the research for a while instead of retrying.
const UA = 'qvac-presentation-coach-demo/1.0 (https://github.com/tetherto/qvac-examples)'
const ENGINE_TIMEOUT_MS = 8000
const COOLDOWN_MS = 15 * 60e3
const refusedUntil = {}

async function getText (url, opts = {}) {
  const r = await fetch(url, {
    method: opts.method || 'GET',
    body: opts.body,
    headers: { 'user-agent': UA, accept: 'application/json', ...(opts.headers || {}) },
    redirect: 'follow',
    signal: AbortSignal.timeout(opts.timeout || ENGINE_TIMEOUT_MS)
  })
  if (!r.ok || r.status === 202) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}`), { refused: [202, 403, 429].includes(r.status) })
  return (await r.text()).slice(0, 3_000_000)
}

const ENGINES = {
  async wikipedia (query) {
    const s = JSON.parse(await getText(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=5&format=json`))
    return (s.query?.search || []).map((x) => ({ title: x.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(x.title.replace(/ /g, '_'))}`, wiki: x.title }))
  }
}

/** Every engine at once, merged by position, duplicates dropped. */
export async function webSearch (query, max = 6) {
  const names = Object.keys(ENGINES).filter((n) => (refusedUntil[n] || 0) <= Date.now())
  const settled = await Promise.allSettled(names.map((n) => ENGINES[n](query)))
  const summary = {}
  const lists = settled.map((s, i) => {
    const n = names[i]
    if (s.status === 'fulfilled') { summary[n] = s.value.length ? 'ok' : 'empty'; return s.value.slice(0, max) }
    summary[n] = s.reason?.refused ? 'refused' : 'failed'
    if (s.reason?.refused) refusedUntil[n] = Date.now() + COOLDOWN_MS
    return []
  })
  const seen = new Set(); const merged = []
  for (let pos = 0; pos < max; pos++) {
    for (const list of lists) {
      const r = list[pos]
      if (!r) continue
      const key = keyOf(r.url)
      if (!seen.has(key)) { seen.add(key); merged.push(r) }
    }
  }
  return { results: merged, summary }
}
const keyOf = (u) => String(u).replace(/^https?:\/\/(www\.|m\.)?/, '').replace(/[#?].*$/, '').replace(/\/$/, '').toLowerCase()
export const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return '' } }

async function wikiArticle (title) {
  const e = JSON.parse(await getText(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exlimit=1&titles=${encodeURIComponent(title)}&format=json`))
  const page = Object.values(e.query?.pages || {})[0]
  // Drop the reference sections at the end of an article.
  return String(page?.extract || '').split(/\n==\s*(See also|References|Notes|External links|Further reading|Bibliography)\s*==/)[0].replace(/\n==+\s*([^=]+?)\s*==+/g, '\n$1.\n').trim()
}

const words = (s) => (String(s).match(/\S+/g) || []).length
const STOP = new Set('the a an of in on at to for is are was were be what when where which who why how does do did this that and or with by from about into your you my our their its it vs versus explained guide introduction overview basics works work'.split(' '))
const fold = (s) => String(s).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
/** The distinctive words of the topic ("how do heat pumps heat a home" -> heat, pumps, home). */
export const topicTerms = (topic) => [...new Set((fold(topic).match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 2 && !STOP.has(w)))]
/**
 * Is the page about the topic? It must name at least two of the topic's words (all of them when there
 * are fewer), matched on their first five letters so a typo or a plural still counts ("pumps" finds
 * "pumping"). Search engines, Wikipedia's in particular, return neighbours that are not.
 */
export function onTopic (text, terms) {
  if (!terms.length) return true
  const t = fold(text)
  const hits = terms.filter((w) => t.includes(w.slice(0, 5))).length
  return hits >= Math.min(2, terms.length)
}
const clipWords = (s, n) => { const w = String(s).split(/(\s+)/); let k = 0; let out = ''; for (const t of w) { if (/\S/.test(t)) { if (k >= n) break; k++ } out += t } return out.trim() }

/**
 * Research a topic: search Wikipedia for each query, read the best articles through its API, keep the
 * ones with enough text that are really about the topic. `step(done, total)` reports progress. Returns the sources with their text.
 */
export async function research (queries, { topic = '', maxPages = 8, maxWordsPerPage = 2500, step } = {}) {
  const terms = topicTerms(topic)
  const searched = await Promise.all(queries.map((q) => webSearch(q, 6).catch(() => ({ results: [], summary: {} }))))
  const engines = {}
  for (const s of searched) for (const [n, v] of Object.entries(s.summary)) if (v === 'ok' || !engines[n]) engines[n] = v
  // Round robin over the queries, so every angle gets pages; one page per site.
  const picked = []; const keys = new Set()
  for (let pos = 0; pos < 6 && picked.length < maxPages * 2; pos++) {
    for (const s of searched) {
      const r = s.results[pos]
      if (!r?.wiki) continue
      const k = keyOf(r.url)
      if (keys.has(k)) continue
      keys.add(k); picked.push(r)
    }
  }
  let done = 0
  step?.(0, Math.min(picked.length, maxPages * 2))
  const read = await Promise.all(picked.slice(0, maxPages * 2).map(async (r) => {
    try {
      const text = await wikiArticle(r.wiki)
      return words(text) >= 150 && onTopic(`${r.title} ${clipWords(text, 1500)}`, terms) ? { title: r.title, url: r.url, host: hostOf(r.url), text: clipWords(text, maxWordsPerPage), words: Math.min(words(text), maxWordsPerPage) } : null
    } catch { return null } finally { step?.(++done, Math.min(picked.length, maxPages * 2)) }
  }))
  const sources = read.filter(Boolean).slice(0, maxPages)
  return { sources, engines, queries }
}
