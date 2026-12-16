// The four models, downloaded once into the SDK's cache (~/.qvac/models): three from the SDK catalog, the ears by URL. Each model answers
// one request at a time, so every call goes through that model's own queue; different models work at
// the same time (the page can hear the next answer while the coach is still writing a note).
import os from 'node:os'
import * as sdk from '@qvac/sdk'
import { encodeWav } from './audio.mjs'

// The coach. Default: Qwen3.5 9B on a Mac with 24 GB or more, Qwen3.5 4B below that. "Deep" is
// Qwen3.6 35B-A3B (a mixture of experts: 35B weights, about 3B active per token, so it writes about as
// fast as the 9B but knows and reasons more); it needs a 48 GB Mac to leave room for everything else. COACH_MODEL=4b|9b|35b picks at start.
export const BRAINS = {
  '4b': { label: 'Qwen3.5 4B', src: sdk.QWEN3_5_4B_MULTIMODAL_Q4_K_M, gb: 2.7, minRamGB: 8 },
  '9b': { label: 'Qwen3.5 9B', src: sdk.QWEN3_5_9B_MULTIMODAL_Q4_K_M, gb: 5.7, minRamGB: 16 },
  '35b': { label: 'Qwen3.6 35B', src: sdk.QWEN3_6_35B_A3B_MULTIMODAL_Q4_K_M, gb: 22.1, minRamGB: 48 }
}
export const RAM_GB = os.totalmem() / 2 ** 30
const DEFAULT_BRAIN = BRAINS[process.env.COACH_MODEL] ? process.env.COACH_MODEL : (RAM_GB >= 23 ? '9b' : '4b')
// The ears: TranscribePsy2-0.6B (25 European languages), 8-bit GGUF from Hugging Face, pinned to one
// commit. It is not in the SDK catalog yet, so the SDK downloads it by URL (715 MB, cached like the rest).
export const EARS_SRC = 'https://huggingface.co/qvac/TranscribePsy2-0.6B-ggufs/resolve/73eabe20227ab95d3bc4610331e62758df8614a0/transcribepsy2-0.6b-q8_0.gguf'
export const LABELS = { ears: 'TranscribePsy2', brain: BRAINS[DEFAULT_BRAIN].label, voice: 'Supertonic 3', index: 'EmbeddingGemma' }
// The coach's voice follows its face: a woman's voice for the woman, a man's for the man.
// COACH_VOICE forces one Supertonic preset for every face.
export const VOICES = { f: 'F1', m: 'M1', dots: 'F1' }
export const PRIO = { live: 2, normal: 1, background: 0 }
const voiceOf = (face) => process.env.COACH_VOICE || VOICES[face] || VOICES.f

export function createModels () {
  // One lane per model: one job at a time, the most urgent first (the live Q&A beats the review, the
  // review beats the background notes on each answer), then in order of arrival. A background job that
  // is running when urgent work arrives is cancelled (SDK cancel by requestId) and runs again after it,
  // so writing notes never makes the speaker wait for the next question.
  const queues = new Map()
  let seq = 0
  const pump = (lane) => {
    if (lane.running || !lane.jobs.length) return
    lane.jobs.sort((a, b) => b.prio - a.prio || a.n - b.n)
    const job = lane.jobs.shift()
    lane.running = job
    job.preempted = false; job.cancel = null
    Promise.resolve().then(() => job.fn(job))
      .then((v) => { if (job.preempted) throw new Error('preempted'); job.resolve(v) })
      .catch((e) => { if (job.preempted) { lane.preempted++; lane.jobs.push(job) } else job.reject(e) })
      .finally(() => { lane.running = null; pump(lane) })
  }
  const serial = (key, fn, prio = PRIO.normal) => new Promise((resolve, reject) => {
    let lane = queues.get(key)
    if (!lane) queues.set(key, (lane = { running: null, jobs: [], preempted: 0 }))
    lane.jobs.push({ fn, prio, resolve, reject, n: seq++ })
    const cur = lane.running
    if (cur && cur.prio === PRIO.background && prio > cur.prio && cur.cancel && !cur.preempted) { cur.preempted = true; cur.cancel() }
    pump(lane)
  })
  const loaded = { ears: null, brain: null, index: null, voice: {} }
  const status = { ears: 'idle', brain: 'idle', index: 'idle', voice: 'idle', restarts: 0 }
  let brainKey = DEFAULT_BRAIN
  const forget = (key, p) => p.catch(() => { if (loaded[key] === p) { loaded[key] = null; status[key] = 'error' } })

  function ears () {
    if (!loaded.ears) {
      loaded.ears = (async () => {
        status.ears = 'loading'
        const id = await sdk.loadModel({ modelSrc: EARS_SRC, modelType: 'parakeet-transcription', modelConfig: { useGPU: true } })
        await sdk.transcribe({ modelId: id, audioChunk: encodeWav(new Float32Array(16000)) }) // the first call is slow: pay it on silence
        status.ears = 'ready'
        return id
      })()
      forget('ears', loaded.ears)
    }
    return loaded.ears
  }
  function brain () {
    if (!loaded.brain) {
      loaded.brain = (async () => {
        status.brain = 'loading'
        // No thinking: the coach answers in short JSON, and thinking doubles the wait between questions.
        const id = await sdk.loadModel({ modelSrc: BRAINS[brainKey].src, modelType: 'llm', modelConfig: { ctx_size: 16384, reasoning_budget: 0 } })
        status.brain = 'ready'
        return id
      })()
      forget('brain', loaded.brain)
    }
    return loaded.brain
  }
  function index () {
    if (!loaded.index) {
      loaded.index = (async () => {
        status.index = 'loading'
        const id = await sdk.loadModel({ modelSrc: sdk.EMBEDDINGGEMMA_300M_Q8_0, modelType: 'embeddings' })
        status.index = 'ready'
        return id
      })()
      forget('index', loaded.index)
    }
    return loaded.index
  }
  // Supertonic reads one language and one preset voice per load: one small instance (130 MB) each.
  function voice (lang, face = 'f') {
    const name = voiceOf(face)
    const key = `${lang}:${name}`
    if (!loaded.voice[key]) {
      const p = (async () => {
        status.voice = 'loading'
        const id = await sdk.loadModel({ modelSrc: sdk.TTS_MULTILINGUAL_SUPERTONIC3_Q8_0, modelConfig: { ttsEngine: 'supertonic', language: lang, voice: name } })
        await sdk.textToSpeech({ modelId: id, text: lang === 'fr' ? 'Bonjour.' : 'Hello.', inputType: 'text', stream: false }).buffer
        status.voice = 'ready'
        return id
      })()
      loaded.voice[key] = p
      p.catch(() => { if (loaded.voice[key] === p) { delete loaded.voice[key]; status.voice = 'error' } })
    }
    return loaded.voice[key]
  }

  /** The SDK worker died: every model id is stale. Forget them; the next call loads again. */
  function recover (err) {
    const msg = `${err?.message || ''} ${err?.code || ''}`
    if (!(err instanceof sdk.WorkerCrashedError) && !/worker (crashed|exited|shut)|WORKER_|5200[23]|not (found|loaded)/i.test(msg)) return false
    loaded.ears = null; loaded.brain = null; loaded.index = null; loaded.voice = {}
    for (const k of ['ears', 'brain', 'index', 'voice']) status[k] = 'idle'
    queues.clear()
    status.restarts++
    return true
  }
  const guard = async (fn) => { try { return await fn() } catch (e) { if (recover(e)) e.restarted = true; throw e } }

  return {
    status,
    labels: LABELS,
    /** How many background jobs were cancelled to let urgent work through (all lanes). */
    preempted: () => [...queues.values()].reduce((n, l) => n + l.preempted, 0),
    brainKey: () => brainKey,
    /** Swap the coach model: the old one is unloaded first (they would not both fit), the new one loads now. */
    async useBrain (key) {
      if (!BRAINS[key] || key === brainKey) return
      const old = loaded.brain
      brainKey = key; LABELS.brain = BRAINS[key].label
      loaded.brain = null; status.brain = 'loading'
      const id = await old?.catch(() => null)
      if (id) await serial(id, () => sdk.unloadModel({ modelId: id, clearStorage: false })).catch(() => {})
      brain().catch(() => {})
    },
    warm: async (langs = ['en']) => { await Promise.all([ears(), index(), brain(), ...langs.flatMap((l) => [voice(l, 'f'), voice(l, 'm')])]) },

    /** 16 kHz WAV bytes to text. */
    hear: (wavBytes, prio = PRIO.normal) => guard(async () => {
      const id = await ears()
      return serial(id, async () => tidyAsr(await sdk.transcribe({ modelId: id, audioChunk: wavBytes })), prio)
    }),

    /** Vectors for a list of texts, in batches. */
    embed: (texts, onBatch, prio = PRIO.normal) => guard(async () => {
      const id = await index()
      const out = []
      for (let i = 0; i < texts.length; i += 16) {
        const batch = texts.slice(i, i + 16).map((t) => String(t).slice(0, 2000))
        const r = await serial(id, () => sdk.embed({ modelId: id, text: batch }), prio)
        out.push(...r.embedding)
        onBatch?.(Math.min(texts.length, i + 16), texts.length)
      }
      return out
    }),

    /** One answer from the coach, as JSON matching `schema`. */
    json: ({ system, user, schema, predict = 900, temp = 0.2, seed = 11, prio = PRIO.normal }) => guard(async () => {
      const id = await brain()
      return serial(id, async (job) => {
        const t = performance.now()
        const run = sdk.completion({
          modelId: id,
          history: [{ role: 'system', content: system }, { role: 'user', content: user }],
          stream: false,
          kvCache: false,
          generationParams: { temp, seed, predict },
          responseFormat: { type: 'json_schema', json_schema: { name: 'out', schema, strict: true } }
        })
        job.cancel = () => sdk.cancel({ requestId: run.requestId }).catch(() => {})
        const f = await run.final
        const text = String(f?.contentText || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim()
        let data
        try { data = JSON.parse(text) } catch { throw new Error('The coach model returned text that is not JSON') }
        data = clean(data)
        return { data, ms: Math.round(performance.now() - t), tokens: f?.stats?.generatedTokens || 0, promptTokens: f?.stats?.promptTokens || 0 }
      }, prio)
    }),

    /** Plain text from the coach model, greedy (for edits that must not wander, like punctuation). */
    text: ({ system, user, predict = 400, prio = PRIO.normal }) => guard(async () => {
      const id = await brain()
      return serial(id, async (job) => {
        const run = sdk.completion({ modelId: id, history: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: false, kvCache: false, generationParams: { temp: 0, predict } })
        job.cancel = () => sdk.cancel({ requestId: run.requestId }).catch(() => {})
        const f = await run.final
        return clean(String(f?.contentText || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim())
      }, prio)
    }),

    /** Text to a 16-bit WAV in the session language. */
    speak: (lang, text, face = 'f') => guard(async () => {
      const id = await voice(lang, face)
      return serial(id, async () => {
        const t = performance.now()
        const r = sdk.textToSpeech({ modelId: id, text, inputType: 'text', stream: false })
        const samples = Int16Array.from(await r.buffer)
        const rate = (await r.sampleRate) || 44100
        return { wav: encodeWav(samples, rate), sec: samples.length / rate, ms: Math.round(performance.now() - t) }
      })
    }),

    async close () {
      const ids = await Promise.all([loaded.ears, loaded.brain, loaded.index, ...Object.values(loaded.voice)].filter(Boolean).map((p) => p.catch(() => null)))
      for (const id of ids.filter(Boolean)) await sdk.unloadModel({ modelId: id, clearStorage: false }).catch(() => {})
      await sdk.close?.().catch?.(() => {})
    }
  }
}

// Qwen sometimes slips a Chinese, Japanese or Korean character into English or French text ("sans校").
// The coach only speaks English and French, so those characters are dropped from every string.
const CJK = /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60]+/g
export function clean (v) {
  // No long dashes on screen or in the coach's voice (QVAC copy rule): a range reads "1 to 4", any other becomes a comma.
  if (typeof v === 'string') return v.replace(CJK, '').replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1 to $2').replace(/\s*[\u2013\u2014]\s*/g, ', ').replace(/\s{2,}/g, ' ').trim()
  if (Array.isArray(v)) return v.map(clean)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
  return v
}

/** TranscribePsy writes <unk> for a character it cannot spell, mostly the French apostrophe. */
export function tidyAsr (text) {
  return dropLoops(sentenceCase(String(text || '').replace(/(\p{L})\s*<unk>\s*(\p{L})/gu, "$1'$2").replace(/<unk>/g, '').replace(/\s{2,}/g, ' ').trim()))
}

/** A speech model that loses the thread repeats itself ("the case of the case of the case of"): a run
 * of 2 to 5 words said three times or more in a row is kept once. */
export function dropLoops (text) {
  const w = text.split(' ')
  for (let n = 2; n <= 5; n++) {
    for (let i = 0; i + n * 3 <= w.length; i++) {
      const key = (k) => w.slice(k, k + n).join(' ').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '')
      let reps = 1
      while (i + (reps + 1) * n <= w.length && key(i + reps * n) === key(i)) reps++
      if (reps >= 3) { w.splice(i + n, (reps - 1) * n); i = Math.max(-1, i - 1) }
    }
  }
  return w.join(' ')
}

/** TranscribePsy sometimes returns a piece in capitals: bring it back to sentence case (acronyms of
 * the material get their capitals back from the vocabulary pass, lib/transcript.mjs). */
export function sentenceCase (text) {
  const letters = text.match(/\p{L}/gu) || []
  const upper = letters.filter((c) => c !== c.toLowerCase()).length
  if (letters.length < 12 || upper / letters.length < 0.7) {
    // A run of three or more words in capitals inside a normal piece ("it IT USES A refrigerant").
    return text.replace(/(?:\b\p{Lu}{1,}['\p{Lu}]*\b[ ,]*){3,}/gu, (run) => run.toLowerCase()).replace(/(^|[.!?]\s+)(\p{Ll})/gu, (m, a, b) => a + b.toUpperCase()).replace(/(?<![\p{L}'])i(?=['\s,.!?]|$)/gu, 'I')
  }
  return text.toLowerCase().replace(/(^|[.!?]\s+)(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/(?<![\p{L}'])i(?=['\s,.!?]|$)/gu, 'I')
}
