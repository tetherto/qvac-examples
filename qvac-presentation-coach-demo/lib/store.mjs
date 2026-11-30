// Sessions on disk: data/sessions/<id>/session.json plus the audio of that session (takes, answers and
// the coach's spoken questions). The material index (passages and their vectors) is kept once per
// material in data/index/<hash>.json, so practising the same topic again needs no new study.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DATA = path.resolve(process.env.COACH_DATA || path.join(HERE, '..', 'data'))
const SESS = path.join(DATA, 'sessions')
const INDEX = path.join(DATA, 'index')
fs.mkdirSync(SESS, { recursive: true })
fs.mkdirSync(INDEX, { recursive: true })

const ID = /^[a-z0-9-]{8,40}$/
export const newId = () => `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`
export const dir = (id) => { if (!ID.test(id)) throw new Error('Bad session id'); return path.join(SESS, id) }

function writeAtomic (file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

export function save (s) {
  fs.mkdirSync(dir(s.id), { recursive: true })
  s.updatedAt = new Date().toISOString()
  writeAtomic(path.join(dir(s.id), 'session.json'), JSON.stringify(s, null, 1))
  return s
}

export function load (id) {
  try { return JSON.parse(fs.readFileSync(path.join(dir(id), 'session.json'), 'utf8')) } catch { return null }
}

export function saveAudio (id, name, buf) {
  if (!/^[a-z0-9-]+\.wav$/.test(name)) throw new Error('Bad audio name')
  fs.mkdirSync(dir(id), { recursive: true })
  fs.writeFileSync(path.join(dir(id), name), buf)
  return name
}
export function audioPath (id, name) {
  if (!/^[a-z0-9-]+\.wav$/.test(name)) return null
  const p = path.join(dir(id), name)
  return fs.existsSync(p) ? p : null
}

/** Every session, newest first, as list rows. */
export function list () {
  let ids = []
  try { ids = fs.readdirSync(SESS).filter((d) => ID.test(d)) } catch {}
  return ids.map(load).filter(Boolean).map((s) => ({
    id: s.id,
    createdAt: s.createdAt,
    topic: s.topic,
    topicKey: s.topicKey,
    lang: s.lang,
    mode: s.mode,
    stage: s.stage,
    score: s.review?.overall ?? null
  })).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export const topicKey = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const cache = new Map()
export function saveIndex (material, index) {
  const key = crypto.createHash('sha256').update(material).digest('hex').slice(0, 20)
  writeAtomic(path.join(INDEX, `${key}.json`), JSON.stringify(index))
  cache.set(key, index)
  return key
}
export function loadIndex (key) {
  if (!key) return { passages: [], vectors: [] }
  if (cache.has(key)) return cache.get(key)
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(INDEX, `${key}.json`), 'utf8'))
    cache.set(key, idx)
    return idx
  } catch { return { passages: [], vectors: [] } }
}

// Saved coach knowledge: one row per indexed knowledge set, so it can be picked again without re-indexing.
const PACKS = path.join(DATA, 'knowledge.json')
export function listPacks () {
  try { return JSON.parse(fs.readFileSync(PACKS, 'utf8')) } catch { return [] }
}
export function savePack (pack) {
  const all = listPacks().filter((p) => p.key !== pack.key)
  all.unshift({ ...pack, savedAt: new Date().toISOString() })
  writeAtomic(PACKS, JSON.stringify(all.slice(0, 50), null, 1))
}
