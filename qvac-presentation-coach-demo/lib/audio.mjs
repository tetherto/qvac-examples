// Audio in and out: read the WAV the page sends, find speech and pauses, cut long takes into pieces
// TranscribePsy can read, and write WAVs back. Everything works on 16 kHz mono Float32.

export const RATE = 16000
const FRAME = 480 // 30 ms at 16 kHz

/** Decode a PCM WAV (8/16/24/32-bit int or 32-bit float, any rate, any channel count) to 16 kHz mono. */
export function decodeWav (buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAV file')
  let off = 12; let fmt = null; let data = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4); const size = buf.readUInt32LE(off + 4)
    if (id === 'fmt ') {
      fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) }
      // WAVE_FORMAT_EXTENSIBLE: the real format code opens the sub-format GUID.
      if (fmt.format === 0xfffe && size >= 26) fmt.format = buf.readUInt16LE(off + 8 + 24)
    }
    if (id === 'data') { data = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size)); break }
    off += 8 + size + (size % 2)
  }
  if (!fmt || !data) throw new Error('WAV without fmt or data')
  const { channels, bits, rate } = fmt
  const isFloat = fmt.format === 3 && bits === 32
  const bps = bits / 8
  const n = Math.floor(data.length / (bps * channels))
  const mono = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let c = 0; c < channels; c++) {
      const p = (i * channels + c) * bps
      if (isFloat) s += data.readFloatLE(p)
      else if (bits === 16) s += data.readInt16LE(p) / 32768
      else if (bits === 24) s += data.readIntLE(p, 3) / 8388608
      else if (bits === 32) s += data.readInt32LE(p) / 2147483648
      else if (bits === 8) s += (data[p] - 128) / 128
    }
    mono[i] = s / channels
  }
  return rate === RATE ? mono : resample(mono, rate, RATE)
}

/** Linear resampling with a crude box low-pass when going down (good enough for speech recognition). */
function resample (x, from, to) {
  let src = x
  if (from > to) {
    const k = Math.max(1, Math.round(from / to))
    src = new Float32Array(x.length)
    let acc = 0
    for (let i = 0; i < x.length; i++) { acc += x[i]; if (i >= k) acc -= x[i - k]; src[i] = acc / Math.min(k, i + 1) }
  }
  const n = Math.floor((src.length * to) / from); const out = new Float32Array(n)
  for (let i = 0; i < n; i++) { const t = (i * from) / to; const j = Math.floor(t); const f = t - j; out[i] = src[j] * (1 - f) + (src[j + 1] ?? src[j]) * f }
  return out
}

/** 16-bit mono WAV of Float32 (or Int16) samples. */
export function encodeWav (samples, rate = RATE) {
  const pcm = samples instanceof Int16Array ? samples : Int16Array.from(samples, (v) => Math.max(-1, Math.min(1, v)) * 32767)
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

/**
 * Where the speaker talks and where they stop. Frames of 30 ms; the bar for speech adapts to the
 * room: three times the noise floor (the quietest tenth of the take), never above a quarter of the
 * loud frames, never below a fixed minimum. Gaps under 250 ms are breaths between words, not pauses.
 */
export function analyse (pcm) {
  const n = Math.floor(pcm.length / FRAME)
  const rms = new Float32Array(n)
  for (let f = 0; f < n; f++) {
    let s = 0
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) s += pcm[i] * pcm[i]
    rms[f] = Math.sqrt(s / FRAME)
  }
  const sorted = Float32Array.from(rms).sort()
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] || 0
  const floor = pct(0.1); const loud = pct(0.95)
  const thr = Math.max(0.004, Math.min(floor * 3, loud * 0.25) || 0.004)
  const speech = Array.from(rms, (v) => v > thr)
  // Fill short gaps (breaths), drop tiny blips (clicks).
  const fill = Math.round(0.25 / 0.03); const blip = 3
  runs(speech, false).forEach(([a, b]) => { if (a > 0 && b < n && b - a < fill) for (let i = a; i < b; i++) speech[i] = true })
  runs(speech, true).forEach(([a, b]) => { if (b - a < blip) for (let i = a; i < b; i++) speech[i] = false })
  const sec = (f) => +(f * 0.03).toFixed(2)
  const voiced = runs(speech, true).map(([a, b]) => ({ start: sec(a), end: sec(b) }))
  const pauses = []
  for (let i = 1; i < voiced.length; i++) pauses.push({ start: voiced[i - 1].end, end: voiced[i].start, sec: +(voiced[i].start - voiced[i - 1].end).toFixed(2) })
  const first = voiced[0]?.start ?? 0; const last = voiced.at(-1)?.end ?? 0
  return {
    durationSec: +(pcm.length / RATE).toFixed(2),
    speechSpanSec: +Math.max(0, last - first).toFixed(2), // first word to last word
    voicedSec: +voiced.reduce((s, v) => s + v.end - v.start, 0).toFixed(2),
    voiced,
    pauses,
    rms,
    threshold: thr
  }
}

function runs (arr, value) {
  const out = []; let a = -1
  for (let i = 0; i <= arr.length; i++) {
    const on = i < arr.length && arr[i] === value
    if (on && a < 0) a = i
    if (!on && a >= 0) { out.push([a, i]); a = -1 }
  }
  return out
}

/**
 * Pieces for the speech model: cut in the middle of pauses, 4 to 20 s each. A stretch with no pause
 * longer than 24 s is cut at its quietest frame. Returns [{start, end}] in seconds.
 */
export function pieces (a, { min = 4, max = 20, hard = 24 } = {}) {
  const out = []
  if (!a.voiced.length) return out
  let start = Math.max(0, a.voiced[0].start - 0.2)
  const cuts = a.pauses.filter((p) => p.sec >= 0.3).map((p) => (p.start + p.end) / 2)
  const must = a.pauses.filter((p) => p.sec >= 1.5).map((p) => (p.start + p.end) / 2)
  const end = Math.min(a.durationSec, a.voiced.at(-1).end + 0.25)
  let i = 0
  while (start < end - 0.05) {
    while (i < cuts.length && cuts[i] <= start + 0.05) i++
    // the last cut that keeps the piece under max, if it is past min
    let cut = null
    for (let j = i; j < cuts.length && cuts[j] - start <= max; j++) if (cuts[j] - start >= min) cut = cuts[j]
    if (cut == null && end - start <= hard) cut = end
    if (cut == null) cut = (i < cuts.length && cuts[i] - start <= hard) ? cuts[i] : quietest(a.rms, start + max * 0.75, start + hard)
    // A long pause always ends a piece, so the transcript can show it where it happened.
    const long = must.find((m) => m > start + 1 && m < cut)
    if (long != null) cut = long
    out.push({ start: +start.toFixed(2), end: +Math.min(cut, end).toFixed(2) })
    start = cut
  }
  return out
}

function quietest (rms, from, to) {
  let best = from; let low = Infinity
  for (let f = Math.floor(from / 0.03); f < Math.min(rms.length, Math.ceil(to / 0.03)); f++) if (rms[f] < low) { low = rms[f]; best = f * 0.03 }
  return best
}

export const slice = (pcm, s) => pcm.subarray(Math.floor(s.start * RATE), Math.min(pcm.length, Math.ceil(s.end * RATE)))
