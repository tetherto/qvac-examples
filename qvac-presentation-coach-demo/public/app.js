// Presentation coach, the page. Four steps: Topic (and the study), Present, Q&A, Feedback.
// Modes: talk + Q&A, talk only, Q&A only. A slide deck PDF added as material is shown in the call.
// The microphone runs in its own 16 kHz audio context; every take and answer goes to the server as a
// 16-bit WAV. The coach's voice comes back as WAV files played through one output context.
const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
const icon = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('aria-hidden', 'true'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', `#i-${name}`); s.append(u); return s }
const txt = (tag, cls, text) => { const e = el(tag, cls, text); e.dataset.content = ''; return e } // content the person reads, not UI copy
const fmt = (s) => { const r = Math.max(0, Math.round(s)); return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}` }

const state = {
  session: null,
  opts: { lang: 'en', mode: 'present', audience: 'intermediate', coach: 'f', brain: '9b', web: 'on' },
  tab: 'talk',
  files: [],
  kfiles: [],
  knowledgeKey: '',
  brainPicked: 0,
  ready: false,
  turn: null,
  qaRunning: false
}

// ---- API ---------------------------------------------------------------------------------------
async function api (path, opts = {}) {
  const r = await fetch(path, opts)
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`)
  return j
}
const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
/** A streamed request: every line is an event. Resolves with all events; throws on an error event. */
async function stream (path, opts, onEvent) {
  const r = await fetch(path, { method: 'POST', ...opts })
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `Request failed (${r.status})`) }
  const reader = r.body.getReader(); const dec = new TextDecoder()
  let buf = ''; const events = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const ev = JSON.parse(line)
      if (ev.type === 'error') throw new Error(ev.error)
      events.push(ev); onEvent?.(ev)
    }
  }
  return events
}

function showError (msg) { $('banner-text').textContent = msg; $('banner').hidden = false }
$('banner-close').onclick = () => { $('banner').hidden = true }

// ---- screens and the step bar ------------------------------------------------------------------
const SCREENS = ['topic', 'study', 'call', 'debrief', 'feedback']
function show (screen, step) {
  for (const x of SCREENS) $(`s-${x}`).hidden = x !== screen
  document.body.dataset.screen = screen
  const order = ['topic', 'present', 'qa', 'feedback']
  const cur = order.indexOf(step || { topic: 'topic', study: 'topic', debrief: 'feedback', feedback: 'feedback' }[screen] || 'topic')
  const mode = state.session?.mode || state.opts.mode
  for (const li of $('steps').children) {
    const i = order.indexOf(li.dataset.step)
    const skipped = (li.dataset.step === 'present' && mode === 'qa') || (li.dataset.step === 'qa' && mode === 'talk')
    li.dataset.s = skipped ? 'skipped' : i === cur ? 'current' : i < cur ? 'done' : 'todo'
    li.querySelector('.num').replaceChildren(li.dataset.s === 'done' ? icon('check') : document.createTextNode(String(i + 1)))
    if (skipped) li.title = mode === 'qa' ? 'Skipped in Q&A only' : 'Skipped in Talk only'; else li.removeAttribute('title')
    if (i === cur) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current')
  }
  $('banner').hidden = true
  window.scrollTo(0, 0)
  if (screen !== 'call') callFace.stop()
  if (screen !== 'debrief') { dbFace.stop(); db.talking = false }
  facePreview()
}

// ---- model status (footer) ---------------------------------------------------------------------
async function pollStatus () {
  try {
    const s = await api('/api/status')
    const list = $('models')
    list.replaceChildren(...['ears', 'brain', 'voice', 'index'].map((k) => { const li = el('li', null, s.models[k].label); li.dataset.s = s.models[k].status; li.title = { ears: 'Hears you', brain: 'Coaches', voice: 'Speaks', index: 'Indexes the material' }[k]; return li }))
    state.ready = Object.values(s.models).every((m) => m.status === 'ready')
    const deep = s.brains.find((b) => b.key === '35b')
    $('f-brain').hidden = !deep?.fits
    const std = s.brains.find((b) => b.key === (s.brain === '4b' ? '4b' : '9b'))
    const seg = $('brain-seg')
    seg.children[0].dataset.v = std.key; seg.children[0].title = std.label; seg.children[1].title = deep ? `${deep.label}, ${Math.round(deep.gb)} GB` : ''
    if (Date.now() - state.brainPicked > 3000) for (const x of seg.children) x.setAttribute('aria-checked', String(x.dataset.v === s.brain))
    renderStudyButton()
    setTimeout(pollStatus, state.ready ? 10000 : 1500)
  } catch { setTimeout(pollStatus, 3000) }
}

// ---- 1. Topic: three pages (topic and format, material, the call), Back and Next -----------------
for (const seg of document.querySelectorAll('[role="radiogroup"][data-name]')) {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || b.parentElement !== seg) return
    for (const x of seg.children) x.setAttribute('aria-checked', String(x === b))
    state.opts[seg.dataset.name] = b.dataset.v
    onOption(seg.dataset.name, b.dataset.v)
  })
  seg.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
    const items = [...seg.children]; const i = items.findIndex((x) => x.getAttribute('aria-checked') === 'true')
    const next = items[(i + (e.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length]
    next.click(); next.focus(); e.preventDefault()
  })
}
function onOption (name, v) {
  if (name === 'mode') { $('f-length').hidden = v === 'qa'; $('f-n').hidden = v === 'talk'; show('topic') }
  if (name === 'brain') { state.brainPicked = Date.now(); post('/api/brain', { key: v }).then(() => { state.ready = false; renderStudyButton(); pollStatus() }).catch((err) => showError(err.message)) }
  if (name === 'matin') { const paste = v === 'paste'; $('zone-material').hidden = paste; $('notes').hidden = !paste; if (paste) $('notes').focus() }
  if (name === 'coach') facePreview()
}

const wiz = { page: 0 }
function wizPage (n) {
  wiz.page = Math.max(0, Math.min(2, n))
  for (const p of document.querySelectorAll('.wpage')) p.hidden = Number(p.dataset.w) !== wiz.page
  $('w-back').hidden = wiz.page === 0
  $('w-next').hidden = wiz.page === 2
  $('study-btn').hidden = wiz.page !== 2
  renderStudyButton()
  facePreview()
  if (wiz.page === 0) $('topic').focus()
}
for (const b of document.querySelectorAll('#wsteps button')) b.onclick = () => wizPage(Number(b.dataset.w))
$('w-back').onclick = () => wizPage(wiz.page - 1)
$('topic').addEventListener('input', renderStudyButton)

function renderStudyButton () {
  const noTopic = !$('topic').value.trim()
  const why = noTopic ? 'Name the topic first' : ''
  const next = $('w-next'); next.disabled = !!why
  if (why) next.title = why; else next.removeAttribute('title')
  for (const b of document.querySelectorAll('#wsteps button')) {
    const i = Number(b.dataset.w)
    b.dataset.s = i === wiz.page ? 'current' : i < wiz.page ? 'done' : 'todo'
    b.querySelector('.num').replaceChildren(b.dataset.s === 'done' ? icon('check') : document.createTextNode(String(i + 1)))
    if (i === wiz.page) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current')
    const off = i > wiz.page && noTopic
    b.disabled = off
    if (off) b.title = why; else b.removeAttribute('title')
  }
  const sb = $('study-btn')
  const swhy = !state.ready ? 'Models loading' : why
  sb.disabled = !!swhy
  if (swhy) sb.title = swhy; else sb.removeAttribute('title')
  $('study-hint').textContent = wiz.page === 2 && !state.ready ? 'Models loading' : ''
}

// Files: the button, or dropped on either card.
async function addFiles (list, into, zone) {
  const label = zone.querySelector('span'); const before = label.textContent
  for (const f of list) {
    if (!/\.(txt|md|markdown|pdf)$/i.test(f.name)) { showError(`${f.name}: use a PDF, txt or md file`); continue }
    label.textContent = `Reading ${f.name}`
    try { into.push(await api('/api/extract', { method: 'POST', headers: { 'x-file-name': encodeURIComponent(f.name) }, body: f })) } catch (e) { showError(`${f.name}: ${e.message}`) }
  }
  label.textContent = before
}
$('file-btn').onclick = () => $('file').click()
$('file').onchange = async () => { await addFiles([...$('file').files], state.files, $('zone-material')); $('file').value = ''; renderFiles() }
$('kfile-btn').onclick = () => $('kfile').click()
$('kfile').onchange = async () => { await addFiles([...$('kfile').files], state.kfiles, $('zone-know')); $('kfile').value = ''; afterKnowledge() }
for (const [card, zone, into, done] of [[$('drop-material'), $('zone-material'), () => state.files, renderFiles], [$('drop-know'), $('zone-know'), () => state.kfiles, () => afterKnowledge()]]) {
  card.addEventListener('dragover', (e) => { if (![...e.dataTransfer.types].includes('Files')) return; e.preventDefault(); zone.classList.add('over') })
  card.addEventListener('dragleave', (e) => { if (!card.contains(e.relatedTarget)) zone.classList.remove('over') })
  card.addEventListener('drop', async (e) => {
    e.preventDefault(); zone.classList.remove('over')
    if (card.id === 'drop-material' && !$('notes').hidden) $('drop-material').querySelector('[data-v="files"]').click()
    await addFiles([...e.dataTransfer.files], into(), zone); done()
  })
}
function afterKnowledge () {
  if (state.kfiles.length) { state.knowledgeKey = ''; $('packs').value = '' }
  renderKnowledge()
}
function renderKnowledge () {
  $('kfiles').replaceChildren(...state.kfiles.map((f, i) => {
    const li = el('li'); li.append(el('span', null, f.name), el('span', 'n', `${f.words.toLocaleString()} words`))
    const x = el('button', 'icon-btn'); x.type = 'button'; x.setAttribute('aria-label', `Remove ${f.name}`); x.append(icon('close'))
    x.onclick = () => { state.kfiles.splice(i, 1); renderKnowledge() }
    li.append(x); return li
  }))
}
async function loadPacks () {
  try {
    const { packs } = await api('/api/knowledge')
    const sel = $('packs')
    sel.hidden = !packs.length
    sel.replaceChildren(el('option', null, 'Saved'), ...packs.map((p) => { const o = el('option', null, `${p.name}, ${p.words.toLocaleString()} words`); o.value = p.key; return o }))
    sel.firstChild.value = ''
    sel.value = state.knowledgeKey
  } catch {}
}
$('packs').onchange = () => { state.knowledgeKey = $('packs').value; if (state.knowledgeKey) { state.kfiles = []; renderKnowledge() } }

function renderFiles () {
  $('files').replaceChildren(...state.files.map((f, i) => {
    const li = el('li'); li.append(el('span', null, f.name), el('span', 'n', `${f.words.toLocaleString()} words${f.file?.deck ? `, ${f.file.count} slides` : ''}`))
    const x = el('button', 'icon-btn'); x.type = 'button'; x.setAttribute('aria-label', `Remove ${f.name}`); x.append(icon('close'))
    x.onclick = () => { state.files.splice(i, 1); renderFiles() }
    li.append(x); return li
  }))
}

// Length in minutes (half minutes allowed) and the number of questions, kept inside their ranges.
const minutes = () => Math.round(Math.max(0.5, Math.min(60, Number($('len').value) || 2)) * 60)
const questionCount = () => Math.round(Math.max(1, Math.min(20, Number($('nq').value) || 5)))
for (const [id, fix] of [['len', () => String(minutes() / 60)], ['nq', () => String(questionCount())]]) $(id).addEventListener('change', () => { $(id).value = fix(); renderSteppers() })
for (const b of document.querySelectorAll('[data-inc]')) {
  b.onclick = () => { const [id, d] = b.dataset.inc.split(':'); const inp = $(id); inp.value = String(Number(inp.value || 0) + Number(d)); inp.dispatchEvent(new Event('change')) }
}
function renderSteppers () {
  for (const b of document.querySelectorAll('[data-inc]')) {
    const [id, d] = b.dataset.inc.split(':'); const inp = $(id); const v = Number(inp.value)
    const off = Number(d) < 0 ? v <= Number(inp.min) : v >= Number(inp.max)
    b.disabled = off
    if (off) b.title = Number(d) < 0 ? `${inp.min} is the least` : `${inp.max} is the most`; else b.removeAttribute('title')
  }
}

/** The coach cards on the last page: the chosen face moves, the others hold still. */
function facePreview () {
  for (const b of document.querySelectorAll('.faces button')) {
    const v = b.querySelector('video')
    if (!v) continue
    const on = wiz.page === 2 && !$('s-topic').hidden && b.getAttribute('aria-checked') === 'true'
    if (on) {
      if (!v.getAttribute('src')) v.src = `assets/coach/${b.dataset.v}-listen-1.mp4`
      v.play().then(() => { v.dataset.on = 'true' }).catch(() => {})
    } else { v.pause(); v.dataset.on = 'false' }
  }
}

$('topic-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  if (wiz.page < 2) { if (!$('w-next').disabled) wizPage(wiz.page + 1); return }
  if ($('study-btn').disabled) return
  try {
    const deck = state.files.find((f) => f.file?.deck)
    const s = await post('/api/sessions', {
      topic: $('topic').value, notes: $('notes').value, files: state.files.map((f) => ({ name: f.name, text: f.text })),
      slides: deck ? { id: deck.file.id, name: deck.name, pages: deck.file.pages } : undefined,
      lang: state.opts.lang, mode: state.opts.mode, targetSec: minutes(), nQuestions: questionCount(),
      audience: state.opts.audience, coach: state.opts.coach, web: state.opts.web === 'on',
      knowledgeFiles: state.kfiles.map((f) => ({ name: f.name, text: f.text })), knowledgeKey: state.knowledgeKey || undefined
    })
    setSession(s)
    await runStudy()
  } catch (err) { showError(err.message) }
})

function setSession (s) {
  state.session = s
  if (location.hash !== `#${s.id}`) history.replaceState(null, '', `#${s.id}`)
}

// ---- progress lists (study, take, review) ------------------------------------------------------
function progress (list, steps) {
  list.replaceChildren(...steps.map((s) => {
    const li = el('li'); li.dataset.id = s.id; li.dataset.s = 'todo'
    const ic = el('span', 'ic'); const bar = el('div', 'bar'); bar.append(el('div'))
    li.append(ic, el('span', 'label', s.label), el('span', 'count'), bar)
    return li
  }))
  return (id, done, total) => {
    if (![...list.children].some((li) => li.dataset.id === id)) return // a step this list does not show
    let seen = false
    for (const li of list.children) {
      if (li.dataset.id === id) {
        seen = true
        const finished = done >= total && total > 0
        li.dataset.s = finished ? 'done' : 'active'
        li.querySelector('.count').textContent = total > 1 ? `${done} / ${total}` : ''
        const bar = li.querySelector('.bar'); bar.classList.toggle('open', total <= 1 && !finished)
        bar.firstChild.style.width = total > 1 || finished ? `${Math.round((done / total) * 100)}%` : ''
        li.querySelector('.ic').replaceChildren(...(finished ? [icon('check')] : []))
      } else if (!seen) {
        li.dataset.s = 'done'; li.querySelector('.ic').replaceChildren(icon('check'))
        const bar = li.querySelector('.bar'); bar.classList.remove('open'); bar.firstChild.style.width = '100%'
      }
    }
  }
}

// ---- study ---------------------------------------------------------------------------------------
async function runStudy () {
  const s = state.session
  show('study')
  $('study-eyebrow').textContent = 'Studying'
  $('study-title').textContent = s.topic
  $('brief').hidden = true
  const hasMaterial = (s.material?.words || 0) >= 40
  const steps = [
    ...(s.web !== false ? [{ id: 'search', label: `Search Wikipedia for a${s.audience === 'intermediate' || s.audience === 'expert' ? 'n' : ''} ${s.audience} audience` }, { id: 'webindex', label: 'Read the articles' }] : []),
    ...(hasMaterial ? [{ id: 'index', label: 'Index your material' }, { id: 'read', label: 'Read it section by section' }] : []),
    ...(s.knowledge && !s.knowledge.key ? [{ id: 'knowledge', label: 'Index the coach\'s references' }] : []),
    { id: 'brief', label: 'Write the brief' },
    ...(s.mode === 'qa' ? [{ id: 'questions', label: 'Prepare the questions' }] : [])
  ]
  const tick = progress($('study-progress'), steps)
  try {
    const ev = await stream(`/api/sessions/${s.id}/study`, {}, (e) => { if (e.type === 'step') tick(e.step, e.done, e.total) })
    setSession(ev.at(-1).session)
    for (const st of steps) tick(st.id, 1, 1)
    renderBrief()
  } catch (e) { showError(`The study stopped: ${e.message}. Try again.`); show('topic') }
}

function renderBrief () {
  const s = state.session
  $('study-eyebrow').textContent = 'Brief ready'
  $('brief').hidden = false
  $('brief-summary').textContent = s.study.summary
  const pages = s.study.web?.sources?.length || 0
  const web = pages ? `${pages} web page${pages === 1 ? '' : 's'}` : ''
  $('brief-source').textContent = s.study.source === 'material'
    ? `From your material, ${s.study.words.toLocaleString()} words${s.study.sections?.total > 1 ? `, ${s.study.sections.studied} of ${s.study.sections.total} sections read` : ''}${web ? `, and ${web}` : ''}`
    : s.study.source === 'web' ? `From ${web}` : 'From general knowledge'
  const pts = s.study.keyPoints.map((k) => { const li = el('li'); li.append(txt('span', 'p', k.point), txt('span', 'd', k.detail)); return li })
  $('brief-points').replaceChildren(...pts)
  $('beyond-wrap').hidden = !s.study.beyond?.length
  $('beyond').replaceChildren(...(s.study.beyond || []).map((b) => txt('li', null, b)))
  $('web-wrap').hidden = !pages
  $('sources').replaceChildren(...(s.study.web?.sources || []).map((x) => {
    const li = el('li'); const a = el('a', null, x.title || x.host); a.href = x.url; a.target = '_blank'; a.rel = 'noopener noreferrer'
    li.append(a, el('span', 'host', x.host)); return li
  }))
  if (s.study.web && !pages) { $('web-wrap').hidden = false; $('sources').replaceChildren(el('li', 'empty', 'Wikipedia has nothing on this topic')) }
  $('go-present').textContent = s.mode === 'qa' ? 'Start Q&A' : 'Start presenting'
}
$('go-present').onclick = () => (state.session.mode === 'qa' ? openQA() : openPresent())
$('brief-back').onclick = () => { history.replaceState(null, '', location.pathname); state.session = null; show('topic'); wizPage(0) }

// ---- audio out (the coach's voice), with a level for the avatar ----------------------------------
let out = null; let outLevel = null; let playing = null; let speech = null
function audioOut () {
  if (!out) {
    out = new AudioContext()
    outLevel = out.createAnalyser(); outLevel.fftSize = 1024
    outLevel.connect(out.destination)
  }
  out.resume()
  return out
}
async function play (url) {
  const ctx = audioOut()
  const buf = await (await fetch(url)).arrayBuffer()
  const audio = await ctx.decodeAudioData(buf)
  stopPlaying()
  return new Promise((resolve) => {
    const src = ctx.createBufferSource(); src.buffer = audio; src.connect(outLevel)
    src.onended = () => { if (playing === src) playing = null; resolve() }
    playing = src
    speech = { src, spans: speechSpans(audio), t0: ctx.currentTime }
    src.start()
  })
}
function stopPlaying () { try { playing?.stop() } catch {} playing = null }

// ---- microphone and camera -----------------------------------------------------------------------
const mic = { ctx: null, stream: null, proc: null, level: null, onFrame: null, muted: false }
async function openMic () {
  if (mic.stream) return
  try { mic.ctx = new AudioContext({ sampleRate: 16000 }) } catch { mic.ctx = new AudioContext() }
  await mic.ctx.resume()
  mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
  const src = mic.ctx.createMediaStreamSource(mic.stream)
  mic.level = mic.ctx.createAnalyser(); mic.level.fftSize = 1024
  mic.proc = mic.ctx.createScriptProcessor(2048, 1, 1)
  const sink = mic.ctx.createGain(); sink.gain.value = 0
  src.connect(mic.level); src.connect(mic.proc); mic.proc.connect(sink); sink.connect(mic.ctx.destination)
  // Muted frames still count as time (silence), so a take keeps its real length.
  mic.proc.onaudioprocess = (e) => { const f = new Float32Array(e.inputBuffer.getChannelData(0)); mic.onFrame?.(mic.muted ? new Float32Array(f.length) : f) }
}
const cam = { stream: null, on: true }
async function openCam () {
  if (cam.stream || !cam.on) return renderCam()
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } })
    $('cam').srcObject = cam.stream
  } catch { cam.on = false }
  renderCam()
}
function closeCam () { for (const t of cam.stream?.getTracks() || []) t.stop(); cam.stream = null; $('cam').srcObject = null }
function renderCam () {
  $('cam').hidden = !cam.stream
  $('me-avatar').hidden = !!cam.stream
  const b = $('btn-cam'); b.classList.toggle('off', !cam.on)
  b.replaceChildren(icon(cam.on ? 'cam' : 'cam-off')); b.setAttribute('aria-pressed', String(!cam.on)); b.setAttribute('aria-label', cam.on ? 'Turn camera off' : 'Turn camera on')
}
function renderMicBtn () {
  const b = $('btn-mic'); b.classList.toggle('off', mic.muted)
  b.replaceChildren(icon(mic.muted ? 'mic-off' : 'mic')); b.setAttribute('aria-pressed', String(mic.muted)); b.setAttribute('aria-label', mic.muted ? 'Unmute microphone' : 'Mute microphone')
  $('me-muted').hidden = !mic.muted
}
$('btn-cam').onclick = async () => { cam.on = !cam.on; if (cam.on) await openCam(); else { closeCam(); renderCam() } }
$('btn-mic').onclick = () => { mic.muted = !mic.muted; renderMicBtn() }

const rmsOf = (f) => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i] * f[i]; return Math.sqrt(s / f.length) }
const level = (rms) => Math.max(0, Math.min(1, (20 * Math.log10(rms + 1e-6) + 60) / 54))
const buf1k = new Float32Array(1024)
function analyserLevel (a) { if (!a) return 0; a.getFloatTimeDomainData(buf1k); return level(rmsOf(buf1k)) }

/** Float32 chunks at `rate` to a 16 kHz 16-bit mono WAV Blob. */
function toWav (chunks, rate) {
  let n = 0; for (const c of chunks) n += c.length
  let pcm = new Float32Array(n); let o = 0
  for (const c of chunks) { pcm.set(c, o); o += c.length }
  if (rate !== 16000) {
    const m = Math.floor((pcm.length * 16000) / rate); const r = new Float32Array(m)
    for (let i = 0; i < m; i++) { const x = (i * rate) / 16000; const j = Math.floor(x); const k = x - j; r[i] = pcm[j] * (1 - k) + (pcm[j + 1] ?? pcm[j]) * k }
    pcm = r
  }
  const buf = new ArrayBuffer(44 + pcm.length * 2); const v = new DataView(buf)
  const w = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)) }
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true)
  return new Blob([buf], { type: 'audio/wav' })
}
function micError (e) {
  showError(e?.name === 'NotAllowedError' ? 'Microphone blocked. Allow it for this page in the browser, then try again.' : `No microphone: ${e?.message || e}`)
}

// ---- the coach's face ----------------------------------------------------------------------------
// A real face is a set of short clips that all start and end on the same frame, so any clip can follow
// any other without a seam: several for listening, speaking and thinking, picked at random each time.
// The speaking clips run only while the coach's voice says words: the voice is cut into spans of
// speech, a short pause holds the frame, a longer one goes back to listening, and the face stops
// talking the moment the voice ends. The abstract face is a dot sphere that moves with the voice.
const CLIPS = { listen: 3, speak: 3, think: 2 }
class FaceView {
  constructor (root) { this.root = root; this.canvas = root.querySelector('canvas'); this.who = null; this.vids = []; this.cur = null; this.state = null }
  get real () { return this.vids.length > 0 }
  setFace (who) {
    if (who === this.who) return
    this.who = who
    for (const v of this.vids) v.remove()
    this.vids = []; this.cur = null; this.state = null
    const real = who === 'f' || who === 'm'
    this.canvas.hidden = real
    if (!real) return
    const before = this.root.querySelector('.name')
    for (const [kind, n] of Object.entries(CLIPS)) {
      for (let i = 1; i <= n; i++) {
        const v = document.createElement('video')
        v.className = 'face'; v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('aria-hidden', 'true')
        v.dataset.kind = kind; v.poster = `assets/coach/${who}.jpg`; v.src = `assets/coach/${who}-${kind}-${i}.mp4`
        v.addEventListener('ended', () => { if (v === this.cur) this.next(this.state) })
        this.root.insertBefore(v, before); this.vids.push(v)
      }
    }
    this.update('listen')
  }
  next (kind) {
    const pool = this.vids.filter((v) => v.dataset.kind === kind)
    const others = pool.filter((v) => v !== this.cur)
    const from = others.length ? others : pool
    const v = from[Math.floor(Math.random() * from.length)]
    const old = this.cur; this.cur = v
    v.currentTime = 0; v.play().catch(() => {})
    v.dataset.on = 'true'
    if (old && old !== v) { old.dataset.on = 'false'; setTimeout(() => { if (this.cur !== old) old.pause() }, 160) }
  }
  /** target: listen, speak, think, or hold (a short pause in the speech: the frame waits). */
  update (target) {
    if (!this.real) return
    if (target === 'hold') { if (this.state === 'speak') { if (!this.cur.paused) this.cur.pause(); return } target = 'listen' }
    if (target === this.state) { if (this.cur?.paused) this.cur.play().catch(() => {}); return }
    this.state = target; this.next(target)
  }
  stop () { for (const v of this.vids) v.pause() }
}
const callFace = new FaceView($('tile-coach'))
const dbFace = new FaceView($('db-coach'))

/** Spans of speech in a voice clip, in seconds: 20 ms windows above the level, gaps under 0.15 s closed. */
function speechSpans (buf) {
  const d = buf.getChannelData(0); const win = Math.max(1, Math.round(buf.sampleRate * 0.02))
  const rms = []
  for (let i = 0; i < d.length; i += win) { let s = 0; const e = Math.min(d.length, i + win); for (let j = i; j < e; j++) s += d[j] * d[j]; rms.push(Math.sqrt(s / (e - i))) }
  let peak = 0; for (const r of rms) peak = Math.max(peak, r)
  const thr = Math.max(0.005, peak * 0.08)
  const spans = []; let start = -1
  rms.forEach((r, i) => { if (r > thr) { if (start < 0) start = i * 0.02 } else if (start >= 0) { spans.push([start, i * 0.02]); start = -1 } })
  if (start >= 0) spans.push([start, rms.length * 0.02])
  const merged = []
  for (const s of spans) { const last = merged.at(-1); if (last && s[0] - last[1] < 0.15) last[1] = s[1]; else merged.push([...s]) }
  return merged.filter(([a, b]) => b - a >= 0.08)
}
const HOLD_GAP = 0.6 // seconds: a shorter pause in the coach's speech holds the frame, a longer one goes back to listening
/** What the face should do for the voice playing now, or null when the coach is silent. */
function voiceTarget () {
  if (!playing || speech?.src !== playing) return null
  const t = out.currentTime - speech.t0; const sp = speech.spans
  if (sp.some(([a, b]) => t >= a && t < b)) return 'speak'
  const prev = sp.findLast(([, b]) => b <= t); const nxt = sp.find(([a]) => a > t)
  return prev && nxt && nxt[0] - prev[1] < HOLD_GAP ? 'hold' : 'listen'
}

const face = { mode: 'idle', t: 0, lv: 0, me: 0 }
function drawDots (c, f) {
  const ctx = c.getContext('2d')
  const dpr = window.devicePixelRatio || 1
  const w = c.clientWidth; const h = c.clientHeight
  if (!w || !h) return
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr) }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const R = Math.min(w, h) * 0.3; const cx = w / 2; const cy = h / 2
  const step = Math.max(7, R / 11)
  const t = f.t
  const lv = f.mode === 'speaking' ? f.lv : f.mode === 'listening' ? f.me * 0.35 : 0
  for (let y = -R; y <= R; y += step) {
    for (let x = -R; x <= R; x += step) {
      const d2 = x * x + y * y
      if (d2 > R * R) continue
      const z = Math.sqrt(R * R - d2) / R // 1 at the centre, 0 at the rim
      let wave = 0
      if (f.mode === 'speaking') wave = Math.sin(Math.sqrt(d2) / (R * 0.18) - t * 9) * 0.5 + 0.5
      else if (f.mode === 'thinking') wave = Math.max(0, Math.cos(Math.atan2(y, x) - t * 3)) ** 6
      else if (f.mode === 'listening') wave = Math.max(0, -x / R) * 0.6 // leans towards you, on the left
      else wave = Math.sin(t * 1.4 + x * 0.02 + y * 0.015) * 0.25 + 0.25
      const b = Math.min(1, 0.18 + 0.55 * z + wave * (0.25 + lv * 0.9))
      const r = step * (0.12 + 0.2 * b + lv * 0.12 * z)
      ctx.fillStyle = `rgba(22, 227, 193, ${0.18 + 0.82 * b})`
      ctx.beginPath(); ctx.arc(cx + x * (1 + lv * 0.06), cy + y * (1 + lv * 0.06), r, 0, Math.PI * 2); ctx.fill()
    }
  }
}
const bars = (id, v) => { const is = $(id).children; const hs = [0.55, 1, 0.55]; for (let i = 0; i < 3; i++) is[i].style.height = `${Math.round(4 + v * 14 * hs[i])}px` }
let lastFrame = 0
function frame (now) {
  const dt = Math.min(0.05, (now - lastFrame) / 1000 || 0); lastFrame = now
  face.t += dt
  const coachLv = analyserLevel(playing ? outLevel : null)
  face.lv = face.lv * 0.6 + coachLv * 0.4
  const meLv = mic.muted ? 0 : analyserLevel(mic.level)
  face.me = face.me * 0.7 + meLv * 0.3
  const vt = voiceTarget()
  const talking = !!playing && face.lv > 0.08
  if (!$('s-call').hidden) {
    if (callFace.real) callFace.update(vt || (face.mode === 'thinking' ? 'think' : 'listen')); else drawDots($('coach-canvas'), face)
    bars('coach-bars', face.lv); bars('me-bars', face.me)
    $('tile-coach').dataset.speaking = String(talking)
    $('tile-me').dataset.speaking = String(face.me > 0.3)
  }
  if (!$('s-debrief').hidden) {
    if (dbFace.real) dbFace.update(vt || 'listen'); else drawDots(dbFace.canvas, { mode: playing ? 'speaking' : 'idle', t: face.t, lv: face.lv, me: 0 })
    bars('db-bars', face.lv)
    $('db-coach').dataset.speaking = String(talking)
    captionTick()
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)

// ---- live captions: the last seconds of what you say, read again every 1.5 s by TranscribePsy ----
const cc = { on: true, timer: null, busy: false, source: null }
function caption (who, text) {
  const show = cc.on && !!text
  $('captions').hidden = !show
  $('cap-who').textContent = who ? `${who}` : ''
  $('cap-text').textContent = text || ''
}
function liveCaptions (getChunks) {
  stopCaptions()
  cc.source = getChunks
  cc.timer = setInterval(async () => {
    if (cc.busy || !cc.on || mic.muted) return
    const chunks = cc.source?.(); if (!chunks?.length) return
    cc.busy = true
    try {
      const r = await api(`/api/hear?session=${state.session?.id || ''}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: toWav(chunks, mic.ctx.sampleRate) })
      if (cc.source === getChunks && r.text) caption('You', r.text)
    } catch {} finally { cc.busy = false }
  }, 1500)
}
function stopCaptions () { clearInterval(cc.timer); cc.timer = null; cc.source = null }
// The last `sec` seconds, started on a quiet frame: a window that opens mid-word makes the speech
// model guess, and a guess shows up as a caption that was never said.
const tail = (chunks, sec) => {
  const n = Math.ceil((sec * (mic.ctx?.sampleRate || 16000)) / 2048)
  let from = Math.max(0, chunks.length - n)
  const quiet = Math.max(0.006, Math.min(...chunks.slice(from).map(rmsOf)) * 3)
  for (let i = from; i < chunks.length - 6; i++) if (rmsOf(chunks[i]) <= quiet) { from = i; break }
  return chunks.slice(from)
}
$('btn-cc').onclick = () => {
  cc.on = !cc.on
  const b = $('btn-cc'); b.classList.toggle('on', cc.on); b.setAttribute('aria-pressed', String(cc.on)); b.setAttribute('aria-label', cc.on ? 'Turn captions off' : 'Turn captions on')
  if (!cc.on) $('captions').hidden = true
  else if ($('cap-text').textContent) $('captions').hidden = false
}

// ---- the call -------------------------------------------------------------------------------------
// One screen for steps 2 and 3. phase: ready, recording, processing, take, qa-ready, speaking,
// listening, thinking, done.
const call = { phase: 'ready', clockT0: 0, clock: null, joined: false }
const rec = { chunks: [], slides: [], t0: 0 }

function setMain (label, { live = false, disabled = false, why = '' } = {}) {
  const b = $('btn-main')
  b.textContent = label; b.dataset.live = String(live); b.disabled = disabled
  if (disabled && why) b.title = why; else b.removeAttribute('title')
}
function coachStatus (text, mode) { $('coach-status').textContent = text; face.mode = mode }
function startClock (target) {
  clearInterval(call.clock); call.clockT0 = performance.now()
  const tick = () => { const sec = (performance.now() - call.clockT0) / 1000; $('clock').textContent = fmt(sec); $('clock').classList.toggle('over', !!target && sec > target) }
  tick(); call.clock = setInterval(tick, 250)
}
function stopClock () { clearInterval(call.clock); call.clock = null }
function togglePanel (open) {
  const on = open ?? $('panel').hidden
  $('panel').hidden = !on
  document.querySelector('.call-body').classList.toggle('with-panel', on)
  const b = $('btn-panel'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? 'Hide the side panel' : 'Show the side panel')
}
$('btn-panel').onclick = () => togglePanel()
$('panel-close').onclick = () => togglePanel(false)

/** Enter the call. Opening the microphone and camera needs the click that brought us here. */
async function joinCall (step) {
  const s = state.session
  show('call', step)
  $('cue-points').replaceChildren(...s.study.keyPoints.map((k) => txt('li', null, k.point)))
  $('call-target').textContent = s.mode === 'qa' ? s.topic : `of ${fmt(s.targetSec)}  ${s.topic}`
  $('clock').textContent = '0:00'; $('clock').classList.remove('over')
  renderMicBtn(); renderCam()
  callFace.setFace(s.coach || 'f')
  audioOut()
  call.left = false
  $('call-review').hidden = true
  try { await openMic() } catch (e) { micError(e); return false }
  openCam()
  loadDeck(s.slides).catch((e) => showError(`The slides could not be shown: ${e.message}`))
  call.joined = true
  return true
}

// ---- the slides: the deck PDF, drawn by pdf.js; arrows, Page Up / Page Down or a clicker turn pages --
const deck = { pdf: null, id: null, page: 1, count: 0, on: true, busy: false, again: false }
async function loadDeck (slides) {
  if (!slides) { deck.pdf = null; deck.id = null; return renderDeck() }
  if (deck.id !== slides.id) {
    const pdfjs = await import('/vendor/pdf.min.mjs')
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs'
    deck.pdf = await pdfjs.getDocument({ url: `/api/files/${slides.id}.pdf`, isEvalSupported: false, enableXfa: false }).promise
    deck.id = slides.id; deck.count = deck.pdf.numPages; deck.page = 1
  }
  renderDeck()
}
function renderDeck () {
  const has = !!deck.pdf
  const b = $('btn-slides'); b.hidden = !has
  b.classList.toggle('on', deck.on); b.setAttribute('aria-pressed', String(deck.on)); b.setAttribute('aria-label', deck.on ? 'Hide the slides' : 'Show the slides')
  const visible = has && deck.on
  $('deck').hidden = !visible
  $('stage').classList.toggle('presenting', visible)
  if (visible) requestAnimationFrame(() => drawSlide())
}
async function drawSlide () {
  if (!deck.pdf || $('deck').hidden) return
  if (deck.busy) { deck.again = true; return }
  deck.busy = true
  try {
    const page = await deck.pdf.getPage(deck.page)
    const box = $('slide-canvas').parentElement.getBoundingClientRect()
    const v1 = page.getViewport({ scale: 1 })
    const fit = Math.min(box.width / v1.width, box.height / v1.height) || 1
    const dpr = window.devicePixelRatio || 1
    const vp = page.getViewport({ scale: fit * dpr })
    const c = $('slide-canvas')
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height)
    c.style.width = `${Math.floor(vp.width / dpr)}px`; c.style.height = `${Math.floor(vp.height / dpr)}px`
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise
    $('slide-n').textContent = `${deck.page} / ${deck.count}`
    c.setAttribute('aria-label', `Slide ${deck.page} of ${deck.count}`)
    for (const [id, off, why] of [['slide-prev', deck.page <= 1, 'This is the first slide'], ['slide-next', deck.page >= deck.count, 'This is the last slide']]) {
      $(id).disabled = off
      if (off) $(id).title = why; else $(id).removeAttribute('title')
    }
  } catch {} finally { deck.busy = false; if (deck.again) { deck.again = false; drawSlide() } }
}
function goSlide (n) {
  if (!deck.pdf) return
  const p = Math.max(1, Math.min(deck.count, n))
  if (p === deck.page) return
  deck.page = p
  if (call.phase === 'recording') rec.slides.push({ page: p, at: +((performance.now() - rec.t0) / 1000).toFixed(2) })
  drawSlide()
}
$('slide-prev').onclick = () => goSlide(deck.page - 1)
$('slide-next').onclick = () => goSlide(deck.page + 1)
$('btn-slides').onclick = () => { deck.on = !deck.on; renderDeck() }
document.addEventListener('keydown', (e) => {
  if ($('s-call').hidden || $('deck').hidden || e.metaKey || e.ctrlKey || e.altKey) return
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return
  if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(e.key)) { goSlide(deck.page + 1); e.preventDefault() }
  if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) { goSlide(deck.page - 1); e.preventDefault() }
})
let resizeT = 0
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(drawSlide, 120) })

async function openPresent () {
  deck.on = true // a new take starts on the slides, even after a Q&A that hid them
  if (!(await joinCall('present'))) return
  const s = state.session
  $('take').hidden = false; $('qa-log').hidden = true; $('call-review').hidden = true
  $('panel-title').textContent = 'Your take'
  $('btn-replay').hidden = true; $('btn-skip').hidden = true
  if (s.presentation) { renderTake(s.presentation, true); togglePanel(true); return }
  togglePanel(false)
  call.phase = 'ready'
  setMain('Start presenting')
  coachStatus('Ready', 'idle')
  const hello = s.lang === 'fr' ? 'Bonjour. J\'ai lu votre support. Commencez quand vous voulez.' : 'Hello. I have read your material. Start whenever you are ready.'
  caption('Coach', hello)
  play(`/api/phrase/${s.lang}/hello?face=${state.session.coach || 'f'}`).catch(() => {})
}

async function startTake () {
  stopPlaying()
  rec.chunks = []
  rec.t0 = performance.now()
  rec.slides = deck.pdf ? [{ page: deck.page, at: 0 }] : []
  call.phase = 'recording'
  togglePanel(false)
  setMain('Stop', { live: true })
  coachStatus('Listening', 'listening')
  caption('', '')
  startClock(state.session.targetSec)
  mic.onFrame = (f) => { rec.chunks.push(f); if (rec.chunks.length * 2048 > 20 * 60 * mic.ctx.sampleRate) stopTake() }
  liveCaptions(() => tail(rec.chunks, 9))
}
async function stopTake () {
  if (call.phase !== 'recording') return
  mic.onFrame = null; stopCaptions(); stopClock()
  caption('', '')
  call.phase = 'processing'
  const wav = toWav(rec.chunks, mic.ctx.sampleRate); rec.chunks = []
  await sendTake(wav)
}
async function sendTake (wav) {
  const s = state.session
  coachStatus('Reading your take', 'thinking')
  setMain('Transcribing', { disabled: true, why: 'Transcribing your take' })
  togglePanel(true)
  $('take-stats').replaceChildren(); $('take-text').replaceChildren(); $('take-text-wrap').hidden = true
  $('take-progress').hidden = false
  $('qa-hint').textContent = ''
  $('retake').disabled = true; $('retake').title = 'Wait for the transcript'
  const tick = progress($('take-progress'), [{ id: 'hear', label: 'Transcribe the take' }, { id: 'clean', label: 'Clean up the transcript' }, ...(s.mode === 'talk' ? [] : [{ id: 'questions', label: 'Prepare the questions' }])])
  try {
    const ev = await stream(`/api/sessions/${s.id}/take`, { headers: { 'content-type': 'audio/wav', 'x-slides': encodeURIComponent(JSON.stringify(rec.slides)) }, body: wav }, (e) => {
      if (e.type === 'step') tick(e.step, e.done, e.total)
      if (e.type === 'take') {
        s.presentation = e.presentation
        renderTake(e.presentation, false)
        $('retake').disabled = false; $('retake').removeAttribute('title')
        if (s.mode === 'talk') { setMain('Get feedback', { disabled: true, why: 'Cleaning up the transcript' }); coachStatus('Reading your take', 'thinking') } else { setMain('Start Q&A', { disabled: true, why: 'Preparing questions' }); coachStatus('Writing questions', 'thinking') }
      }
    })
    const last = ev.at(-1)
    if (last.session) setSession(last.session)
    if (!state.session.presentation?.transcript) {
      showError('No speech in that take. Check the microphone and record again.')
      call.phase = 'ready'; setMain('Start presenting'); coachStatus('Ready', 'idle'); return
    }
    $('take-progress').hidden = true
    takeReady()
  } catch (e) {
    showError(`The take could not be processed: ${e.message}`)
    call.phase = 'ready'; setMain('Start presenting'); coachStatus('Ready', 'idle')
    $('retake').disabled = false; $('retake').removeAttribute('title')
  }
}
function takeReady () {
  call.phase = 'take'
  const talkOnly = state.session.mode === 'talk'
  setMain(talkOnly ? 'Get feedback' : 'Start Q&A')
  coachStatus(talkOnly ? 'Ready' : 'Ready for questions', 'idle')
  $('qa-hint').textContent = !talkOnly && state.session.qa ? `${state.session.qa.questions.length} questions ready` : ''
}
function renderTake (p, ready) {
  const m = p.metrics
  $('take-text-wrap').hidden = false
  const stat = (label, value, unit, flag) => { const d = el('div'); const dd = el('dd', null, value); if (unit) dd.append(el('span', 'u', unit)); dd.dataset.flag = String(!!flag); d.append(el('dt', null, label), dd); return d }
  $('take-stats').replaceChildren(
    stat('Length', fmt(m.durationSec), `of ${fmt(m.targetSec)}`, Math.abs(m.durationSec - m.targetSec) / m.targetSec > 0.15),
    stat('Pace', String(m.wpm), 'wpm', m.wpm < m.pace[0] || m.wpm > m.pace[1]),
    stat('Fillers', String(m.fillers), m.fillerCounts[0] ? `"${m.fillerCounts[0][0]}"` : '', m.fillersPerMin > 2),
    stat('Long pauses', String(m.longPauses), '2 s+', m.longPauses / Math.max(0.5, m.speakingSec / 60) > 1)
  )
  $('take-text').replaceChildren(...transcriptNodes(p))
  if (ready) { $('take-progress').hidden = true; takeReady() }
}
/** The transcript as paragraphs with their time, filler words marked and long pauses shown. */
function transcriptNodes (p) {
  const long = (p.pauses || []).filter((x) => x.sec >= 2)
  const nodes = []
  p.segments.forEach((seg, i) => {
    const para = el('p'); para.append(el('span', 't', fmt(seg.start)))
    const body = el('span'); body.dataset.content = ''
    let at = 0
    for (const [idx, len] of seg.fillers || []) { body.append(seg.text.slice(at, idx)); body.append(el('mark', null, seg.text.slice(idx, idx + len))); at = idx + len }
    body.append(seg.text.slice(at))
    para.append(body); nodes.push(para)
    const next = p.segments[i + 1]
    const gap = next && long.find((x) => x.start >= seg.start && x.start <= next.start + 0.5 && x.end <= next.end + 0.5)
    if (gap) nodes.push(el('span', 'pause', `${gap.sec.toFixed(1)} s pause`))
  })
  return nodes
}
$('take-play').onclick = () => play(`/api/sessions/${state.session.id}/audio/${state.session.presentation.audio}`).catch((e) => showError(e.message))
$('retake').onclick = () => { stopPlaying(); togglePanel(false); call.phase = 'ready'; setMain('Start presenting'); coachStatus('Ready', 'idle'); caption('', ''); $('clock').textContent = '0:00' }

// ---- Q&A, in the same call -------------------------------------------------------------------------
const END_SILENCE = 2.4 // seconds of quiet that end an answer
const END_SILENCE_SHORT = 3.5 // the same while the answer is still short: people pause to think after "Well..."
const SHORT_ANSWER = 4 // seconds of speech below which an answer counts as short
const MIN_VOICED = 0.8 // seconds of speech before a silence can end an answer: a cough, a click or the room is not one
const START_GUARD = 0.4 // seconds after the coach stops when its voice can still echo in the room
const NO_ANSWER = 15 // seconds without speech: counted as no answer

async function openQA () {
  const s = state.session
  if (!call.joined || $('s-call').hidden) { if (!(await joinCall('qa'))) return } else show('call', 'qa')
  $('take').hidden = true; $('qa-log').hidden = false; $('call-review').hidden = true
  $('panel-title').textContent = 'Answers'
  togglePanel(false)
  const answered = (s.qa?.turns || []).filter((t) => t.answer)
  $('turns').replaceChildren(...answered.map(turnItem).reverse())
  $('turns-empty').hidden = answered.length > 0
  $('btn-replay').hidden = false; $('btn-skip').hidden = false
  $('btn-replay').disabled = true; $('btn-skip').disabled = true
  // Questions are face to face, as when someone stops sharing in a call; the slides button brings them back.
  if (deck.pdf && deck.on) { deck.on = false; renderDeck() }
  $('call-target').textContent = s.topic
  caption('', '')
  call.phase = 'qa-ready'
  startClock(0)
  if (!s.qa) {
    setMain('Start Q&A', { disabled: true, why: 'Preparing questions' })
    coachStatus('Writing questions', 'thinking')
    caption('', '')
    try {
      const ev = await stream(`/api/sessions/${s.id}/questions`, {})
      setSession(ev.at(-1).session)
    } catch (e) { showError(`Questions could not be prepared: ${e.message}`); return }
  }
  return startQA()
}

async function startQA () {
  const s = state.session
  state.qaRunning = true
  setMain('Coach speaking', { disabled: true, why: 'The coach is asking' })
  try {
    const { turn, done } = await post(`/api/sessions/${s.id}/next`)
    if (done) return finishQA()
    if (!(s.qa?.turns || []).some((t) => t.answer)) {
      coachStatus('Speaking', 'speaking')
      caption('Coach', s.lang === 'fr' ? 'Passons aux questions.' : 'Let us start the questions.')
      await play(`/api/phrase/${s.lang}/start?face=${state.session.coach || 'f'}`)
    }
    await ask(turn)
  } catch (e) { showError(e.message); state.qaRunning = false; setMain('Start Q&A') }
}

function turnItem (t) {
  const li = el('li'); li.append(txt('span', 'q', `${t.kind === 'followup' ? 'Follow-up' : `Q${t.qi + 1}`}: ${t.text}`))
  const a = el('span', 'a', t.answer?.skipped ? 'Skipped' : (t.answer?.text || 'No answer heard')); a.dataset.content = ''
  li.append(a); return li
}

async function ask (turn) {
  state.turn = turn
  call.phase = 'speaking'
  coachStatus(`Question ${turn.number} of ${turn.total}${turn.kind === 'followup' ? ', follow-up' : ''}`, 'speaking')
  caption('Coach', turn.text)
  setMain('Coach speaking', { disabled: true, why: 'The coach is asking' })
  $('btn-replay').disabled = true; $('btn-skip').disabled = true
  await play(turn.audio)
  await listen()
}

/** Listen for one answer: it ends after END_SILENCE of quiet, on Done, or after NO_ANSWER with no speech. */
function listen () {
  return new Promise((resolve) => {
    const chunks = []; const rate = mic.ctx.sampleRate
    let floor = 0.004; let loud = 0; let spoke = false; let quiet = 0; let t = 0; let lastVoice = 0; let voiced = 0
    const frameSec = 2048 / rate
    call.phase = 'listening'
    coachStatus('Listening', 'listening')
    setMain('Done answering')
    $('btn-replay').disabled = false; $('btn-skip').disabled = false
    const finish = (how) => {
      mic.onFrame = null; stopCaptions()
      state.finishListen = null
      const keep = spoke ? Math.min(chunks.length, Math.ceil((lastVoice + 0.5) / frameSec)) : chunks.length
      resolve(how === 'skip' ? null : answer(toWav(chunks.slice(0, keep), rate)))
    }
    state.finishListen = finish
    mic.onFrame = (f) => {
      chunks.push(f); t += frameSec
      if (t < START_GUARD) return
      const r = rmsOf(f)
      const thr = Math.max(0.01, floor * 3)
      if (r > thr) { loud++; if (loud >= 2) { spoke = true; quiet = 0; lastVoice = t; voiced += loud === 2 ? 2 * frameSec : frameSec } } else { loud = 0; if (!spoke) floor = floor * 0.95 + r * 0.05; else quiet += frameSec }
      if (spoke && quiet >= (voiced < SHORT_ANSWER ? END_SILENCE_SHORT : END_SILENCE)) {
        // Too little speech to be an answer (an echo, a cough): keep waiting for the real one.
        if (voiced >= MIN_VOICED) finish('silence'); else { spoke = false; quiet = 0; voiced = 0 }
      } else if (!spoke && t >= NO_ANSWER) finish('none')
      else if (t >= 180) finish('max')
    }
    liveCaptions(() => (spoke ? tail(chunks, 12) : null))
  })
}

async function answer (wav) {
  const s = state.session
  call.phase = 'thinking'
  coachStatus('Thinking', 'thinking')
  setMain('Coach thinking', { disabled: true, why: 'The coach is reading your answer' })
  $('btn-replay').disabled = true; $('btn-skip').disabled = true
  const thanks = play(`/api/phrase/${s.lang}/thanks?face=${state.session.coach || 'f'}`).catch(() => {})
  let next = null; let retry = null; let heard = ''
  try {
    await stream(`/api/sessions/${s.id}/answer`, { headers: { 'content-type': 'audio/wav' }, body: wav }, (e) => {
      if (e.type === 'heard') { heard = e.text; caption('You', e.text) }
      if (e.type === 'retry') retry = e.audio
      if (e.type === 'next') next = e
    })
  } catch (e) { showError(`That answer could not be processed: ${e.message}`); call.phase = 'listening'; return listen() }
  await thanks
  if (retry) {
    coachStatus('Speaking', 'speaking')
    caption('Coach', s.lang === 'fr' ? 'Pardon, je n\'ai pas entendu. Pouvez-vous répondre à nouveau ?' : 'Sorry, I did not catch that. Could you answer again?')
    await play(retry); return listen()
  }
  $('turns').prepend(turnItem({ ...state.turn, answer: { text: heard } })); $('turns-empty').hidden = true
  if (next.done) return finishQA()
  return ask(next.turn)
}

$('btn-replay').onclick = async () => {
  if (!state.turn || !state.finishListen) return
  mic.onFrame = null; stopCaptions(); state.finishListen = null
  coachStatus('Speaking', 'speaking'); caption('Coach', state.turn.text)
  setMain('Coach speaking', { disabled: true, why: 'The coach is asking' })
  await play(state.turn.audio)
  listen()
}
$('btn-skip').onclick = async () => {
  if (!state.turn) return
  stopPlaying()
  if (state.finishListen) state.finishListen('skip')
  coachStatus('Thinking', 'thinking')
  setMain('Coach thinking', { disabled: true, why: 'Moving to the next question' })
  try {
    let next = null
    await stream(`/api/sessions/${state.session.id}/skip`, {}, (e) => { if (e.type === 'next') next = e })
    $('turns').prepend(turnItem({ ...state.turn, answer: { skipped: true } })); $('turns-empty').hidden = true
    if (next.done) return finishQA()
    await ask(next.turn)
  } catch (e) { showError(e.message) }
}

$('btn-main').onclick = () => {
  const p = call.phase
  if (p === 'ready') return startTake()
  if (p === 'recording') return stopTake()
  if (p === 'take') return state.session.mode === 'talk' ? startFeedback() : openQA()
  if (p === 'qa-ready') return startQA()
  if (p === 'listening') return state.finishListen?.('done')
}

function finishQA () {
  state.qaRunning = false; state.turn = null
  return startFeedback()
}

// ---- the end of the call: the coach writes the feedback, says the short version out loud, and the
// full report opens on screen.
const SAY = {
  end: { en: 'That was my last question. Give me a moment to put my notes together.', fr: 'C\'était ma dernière question. Laissez-moi un instant pour rassembler mes notes.' },
  review: { en: 'Thank you. Give me a moment to put my notes together.', fr: 'Merci. Laissez-moi un instant pour rassembler mes notes.' }
}
const reviewSteps = (s) => [
  ...(s.presentation ? [{ id: 'talk', label: 'Grade the talk' }] : []),
  ...(s.mode !== 'talk' ? [{ id: 'answers', label: 'Write notes on each answer' }] : []),
  { id: 'advice', label: 'Write the advice' },
  { id: 'voice', label: 'Record the summary' }
]
async function startFeedback () {
  const s = state.session
  call.phase = 'reviewing'
  stopClock(); stopCaptions(); mic.onFrame = null; state.finishListen = null
  $('btn-replay').disabled = true; $('btn-skip').disabled = true
  setMain('Writing feedback', { disabled: true, why: 'The coach is writing your feedback' })
  $('take').hidden = true; $('qa-log').hidden = true; $('call-review').hidden = false
  $('panel-title').textContent = 'Feedback'
  togglePanel(true)
  const key = s.mode === 'talk' ? 'review' : 'end'
  coachStatus('Speaking', 'speaking')
  caption('Coach', SAY[key][s.lang] || SAY[key].en)
  const said = play(`/api/phrase/${s.lang}/${key}?face=${s.coach || 'f'}`).catch(() => {})
  const reviewing = reviewStream([progress($('call-progress'), reviewSteps(s)), progress($('review-progress'), reviewSteps(s))])
  await said
  if (call.phase === 'reviewing') { coachStatus('Writing feedback', 'thinking'); caption('', '') }
  try { await reviewing } catch (e) { showError(`The review stopped: ${e.message}`); setMain('Writing feedback', { disabled: true, why: 'The review stopped' }); return }
  if (call.left) return openDebrief()
  // The coach takes the floor: face to face for the short version, then the feedback slides.
  call.phase = 'done'
  leaveCall()
  openDebrief({ speak: true })
}
/** Run the review, ticking every progress list given; resolves when the session holds the review. */
async function reviewStream (ticks) {
  const ev = await stream(`/api/sessions/${state.session.id}/review`, {}, (e) => { if (e.type === 'step') for (const t of ticks) t(e.step, e.done, e.total) })
  setSession(ev.at(-1).session)
}

/** Leave: stop listening, recording and the camera. */
function leaveCall () {
  stopPlaying(); stopCaptions(); stopClock()
  mic.onFrame = null; state.finishListen = null
  closeCam(); call.joined = false
  caption('', '')
}
$('btn-leave').onclick = () => {
  const s = state.session
  if (call.phase === 'reviewing') {
    // The review goes on: its progress shows on the feedback screen and the report opens there.
    call.left = true; leaveCall()
    show('feedback'); $('review').hidden = true; $('review-progress').hidden = false
    return
  }
  const answered = (s.qa?.turns || []).some((t) => t.answer)
  leaveCall()
  state.qaRunning = false; state.turn = null
  if (answered || (s.mode === 'talk' && s.presentation)) return runReview()
  show('study'); renderBrief()
}

// ---- 4a. Debrief: the coach gives the short version face to face, then shares the feedback slides --
const db = { slides: [], i: 0, phase: 'talk', talking: false, cap: { sentences: [], weights: [], last: -1 } }

function openDebrief ({ speak = true } = {}) {
  const s = state.session; const r = s.review
  if (!r || r.version !== 2) return runReview()
  stopPlaying()
  show('debrief', 'feedback')
  dbFace.setFace(s.coach || 'f')
  buildSlides(s, r)
  if (speak && r.spokenAudio) return debriefTalk()
  debriefSlides(0)
}

function setPhase (p) {
  const apply = () => {
    db.phase = p
    $('db-body').dataset.phase = p
    $('fs-prev').hidden = p !== 'slides'; $('fs-next').hidden = p !== 'slides'
    $('fs-n').hidden = p !== 'slides'; $('fs-title').hidden = p !== 'slides'
    $('db-main').textContent = p === 'talk' ? 'See the slides' : 'Next'
    if (p === 'talk') { $('db-main').disabled = false; $('db-main').removeAttribute('title') }
    if (p === 'slides') fitSlides()
  }
  // The animated swap only when the page is on screen; a transition aborted by a hidden tab is not an error.
  if (document.startViewTransition && !document.hidden && !$('s-debrief').hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const vt = document.startViewTransition(apply)
    for (const p of [vt.ready, vt.finished, vt.updateCallbackDone]) p?.catch(() => {})
  } else apply()
}

/** The spoken summary, with the coach's face and captions that follow the voice. */
async function debriefTalk () {
  const s = state.session; const r = s.review
  setPhase('talk')
  const sentences = String(r.spoken || '').split(/(?<=[.!?])\s+/).filter(Boolean)
  const total = sentences.reduce((n, x) => n + x.length, 0) || 1
  db.cap = { sentences, weights: sentences.map((x) => x.length / total), last: -1 }
  $('db-cap-text').textContent = sentences[0] || ''
  $('db-cap').hidden = !sentences.length
  $('db-status').textContent = 'Speaking'
  db.talking = true
  const ctx = audioOut()
  const done = play(`/api/sessions/${s.id}/audio/${r.spokenAudio}`).catch(() => {})
  // A page opened without a click cannot play sound: show the slides instead of waiting for ever.
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (ctx.state !== 'running') { db.talking = false; stopPlaying(); $('db-status').textContent = ''; return debriefSlides(0) }
  await done
  const finished = db.talking
  db.talking = false
  $('db-status').textContent = ''
  if (finished && db.phase === 'talk' && !$('s-debrief').hidden) setTimeout(() => { if (db.phase === 'talk' && !db.talking) debriefSlides(0) }, 700)
}
function captionTick () {
  if (!db.talking || !speech || speech.src !== playing) return
  const t = out.currentTime - speech.t0
  let voiced = 0; let total = 0
  for (const [a, b] of speech.spans) { total += b - a; voiced += Math.max(0, Math.min(b, t) - a) }
  const f = total ? voiced / total : 0
  let acc = 0; let i = 0
  for (; i < db.cap.weights.length - 1; i++) { acc += db.cap.weights[i]; if (f < acc) break }
  if (i !== db.cap.last) { db.cap.last = i; $('db-cap-text').textContent = db.cap.sentences[i] || '' }
}

function debriefSlides (i) {
  if (db.talking) { db.talking = false; stopPlaying() }
  $('db-status').textContent = ''
  if (db.phase !== 'slides') setPhase('slides')
  goFs(i)
}
function goFs (i) {
  db.i = Math.max(0, Math.min(db.slides.length - 1, i))
  db.slides.forEach((x, k) => {
    const on = k === db.i
    x.el.dataset.on = String(on)
    x.el.setAttribute('aria-hidden', String(!on))
    x.el.inert = !on
    if (on) for (const fg of x.el.querySelectorAll('.ring .fg')) fg.style.strokeDashoffset = fg.dataset.to
    x.nav.setAttribute('aria-current', String(on))
  })
  const cur = db.slides[db.i]
  $('fs-n').textContent = `${db.i + 1} / ${db.slides.length}`
  $('fs-title').textContent = cur?.question ? cur.title.split(' ')[0] : (cur?.title || '')
  const first = db.i === 0; const last = db.i === db.slides.length - 1
  for (const [id, off, why] of [['fs-prev', first, 'This is the first slide'], ['fs-next', last, 'This is the last slide']]) {
    $(id).disabled = off; if (off) $(id).title = why; else $(id).removeAttribute('title')
  }
  const m = $('db-main')
  m.disabled = db.phase === 'slides' && last
  if (m.disabled) m.title = 'This is the last slide'; else m.removeAttribute('title')
  cur?.nav.scrollIntoView({ block: 'nearest' })
}
function fitSlides () {
  const box = $('db-deck').getBoundingClientRect()
  const k = Math.max(0.2, Math.min(box.width / 1280, box.height / 720))
  $('fs-frame').style.width = `${Math.floor(1280 * k)}px`; $('fs-frame').style.height = `${Math.floor(720 * k)}px`
  $('fs').style.transform = `scale(${k})`
}
window.addEventListener('resize', () => { if (!$('s-debrief').hidden && db.phase === 'slides') fitSlides() })
$('db-main').onclick = () => (db.phase === 'talk' ? debriefSlides(0) : goFs(db.i + 1))
$('fs-prev').onclick = () => goFs(db.i - 1)
$('fs-next').onclick = () => goFs(db.i + 1)
$('db-replay').onclick = () => { if (state.session?.review?.spokenAudio) debriefTalk() }
$('db-report').onclick = () => { db.talking = false; stopPlaying(); dbFace.stop(); renderReview() }
document.addEventListener('keydown', (e) => {
  if ($('s-debrief').hidden || db.phase !== 'slides' || e.metaKey || e.ctrlKey || e.altKey) return
  if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(e.key)) { goFs(db.i + 1); e.preventDefault() }
  if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) { goFs(db.i - 1); e.preventDefault() }
})

// ---- the slides: authored at 1280 x 720, scaled to fit; each one short, the full report has the rest --
const clampEl = (tag, cls, n, text) => txt(tag, `${cls || ''} clamp${n}`.trim(), text)
function ringEl (v, label) {
  const R = 124; const C = 2 * Math.PI * R
  const wrap = el('div', 'ring')
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 280 280'); svg.setAttribute('aria-hidden', 'true')
  for (const cls of ['bg', 'fg']) {
    const c = document.createElementNS(ns, 'circle'); c.setAttribute('cx', '140'); c.setAttribute('cy', '140'); c.setAttribute('r', String(R)); c.setAttribute('class', cls)
    if (cls === 'fg') { c.style.strokeDasharray = String(C); c.style.strokeDashoffset = String(C); c.dataset.to = String(C * (1 - Math.max(0, Math.min(100, v)) / 100)) }
    svg.append(c)
  }
  const mid = el('div', 'mid'); mid.append(el('span', 'v', String(v)), el('span', 'l', label))
  wrap.append(svg, mid); return wrap
}
function statEl (label, value, unit, { flag = false, meter = null } = {}) {
  const d = el('div', 'stat'); d.dataset.flag = String(!!flag)
  const v = el('span', 'v', value); if (unit) v.append(el('small', null, unit))
  d.append(v, el('span', 'l', label))
  if (meter != null) { const m = el('div', 'meter'); const i = el('i'); i.style.width = `${meter}%`; m.append(i); d.append(m) }
  return d
}
function slideEl (kicker, title, body, { q = false } = {}) {
  const sl = el('section', 'slide'); sl.setAttribute('aria-roledescription', 'slide')
  const top = el('div', 'top-row'); top.append(el('span', 'kicker', kicker), el('span', 'count'))
  sl.append(top)
  if (title) sl.append(clampEl('h2', q ? 'q' : '', 2, title))
  const b = el('div', 'body'); b.append(...[].concat(body).filter(Boolean)); sl.append(b)
  return sl
}
function adviceList (items) {
  const ol = el('ol', 'advice')
  ol.append(...(items || []).slice(0, 3).map((i) => { const li = el('li'); li.append(clampEl('span', 't', 2, i.title.replace(/[.]$/, '')), clampEl('span', 'h', 2, i.how)); return li }))
  return ol
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

function buildSlides (s, r) {
  const list = []
  const add = (section, title, elx, score, question = false) => list.push({ section, title, el: elx, score, question })
  const t = r.talk; const q = r.qa

  // Overview
  {
    const right = el('div', 'right')
    right.append(clampEl('p', 'headline', 3, r.headline))
    const row = el('div', 'tiles2')
    if (t) row.append(statEl('Talk', String(t.score), '/100', { meter: t.score }))
    if (q) row.append(statEl('Q&A', String(q.score), '/100', { meter: q.score }))
    right.append(row)
    const prev = r.history.at(-1)
    right.append(el('span', 'delta', prev ? `${r.overall - prev.score >= 0 ? '+' : ''}${r.overall - prev.score} since your last session on this topic` : 'First session on this topic'))
    const ov = el('div', 'ov'); ov.append(ringEl(r.overall, 'Overall'), right)
    add('Overview', 'Overview', slideEl(`Feedback, ${s.topic}`, null, ov), r.overall)
  }

  if (t) {
    const m = r.delivery.talk
    const best = Math.max(...t.criteria.map((c) => c.score))
    const rows = el('div', 'rows')
    for (const c of t.criteria) {
      const row = el('div', 'srow'); row.dataset.best = String(c.score === best)
      const tr = el('div', 'track'); const i = el('i'); i.style.width = `${c.score}%`; tr.append(i)
      const why = el('p', 'why clamp2'); why.dataset.content = ''
      if (c.key === 'delivery' && m) why.textContent = `${m.wpm} words a minute, ${plural(m.fillers, 'filler')}, ${plural(m.longPauses, 'long pause')}`
      else { why.append(c.comment || ''); if (c.quote) { why.append(' '); why.append(txt('q', null, c.quote)) } }
      row.append(el('span', 'n', NAMES[c.key] || c.key), tr, el('span', 'v', String(c.score)), why)
      rows.append(row)
    }
    add('Talk', 'Scores', slideEl('Talk', `Your talk scored ${t.score}`, rows), t.score)

    const covered = t.keyPoints.filter((k) => k.status === 'covered').length
    const pl = el('ul', 'plist')
    pl.append(...t.keyPoints.slice(0, 6).map((k) => {
      const li = el('li'); li.dataset.s = k.status
      li.append(icon(k.status), clampEl('span', 'p', 1, k.point), el('span', 'st', { covered: 'Covered', partial: 'Partial', missed: 'Missed' }[k.status]))
      const d = k.quote ? `"${k.quote}"` : k.status !== 'covered' ? k.detail : ''
      if (d) li.append(clampEl('span', 'd', 1, d))
      return li
    }))
    add('Talk', 'Key points', slideEl('Talk', `${covered} of ${plural(t.keyPoints.length, 'key point')} covered`, pl))

    if (m) {
      const g = el('div', 'grid4')
      const lenOff = Math.abs(m.durationSec - m.targetSec) / m.targetSec > 0.15
      g.append(
        statEl(`Length, aim ${fmt(m.targetSec)}`, fmt(m.durationSec), '', { flag: lenOff }),
        statEl(`Words a minute, aim ${m.pace[0]} to ${m.pace[1]}`, String(m.wpm), '', { flag: m.wpm < m.pace[0] || m.wpm > m.pace[1] }),
        statEl(m.fillerCounts.length ? `Fillers: ${m.fillerCounts.slice(0, 2).map(([w]) => `"${w}"`).join(', ')}` : 'Fillers', String(m.fillers), '', { flag: m.fillersPerMin > 2 }),
        statEl('Pauses of 2 s or more', String(m.longPauses), '', { flag: m.longPauses / Math.max(0.5, m.speakingSec / 60) > 1 })
      )
      const body = [g]
      if (t.slides?.length) {
        const total = t.slides.reduce((n, x) => n + x.sec, 0) || 1; const max = Math.max(...t.slides.map((x) => x.sec))
        const ul = el('ul', 'slbars')
        ul.append(...t.slides.slice(0, 8).map((x) => { const li = el('li'); const tr = el('div', 'track'); const i = el('i'); i.style.width = `${(x.sec / max) * 100}%`; tr.append(i); li.append(el('span', null, `Slide ${x.page}`), tr, el('span', 'v', `${fmt(x.sec)}, ${Math.round((x.sec / total) * 100)}%`)); return li }))
        body.push(el('h3', 'sub', 'Time per slide'), ul)
      }
      add('Talk', 'Delivery', slideEl('Talk', 'How you sounded', body))
    }

    if (t.accuracyIssues.length) {
      const pl2 = el('ul', 'plist')
      pl2.append(...t.accuracyIssues.slice(0, 4).map((x) => { const li = el('li'); li.dataset.s = 'wrong'; li.append(icon('wrong'), clampEl('q', 'p', 2, x.quote), el('span'), clampEl('span', 'd', 2, x.issue)); return li }))
      add('Talk', 'Accuracy', slideEl('Talk', 'Check these facts', pl2))
    }
    if (t.improvements?.length) add('Talk', 'Improve the talk', slideEl('Talk', `${plural(Math.min(3, t.improvements.length), 'thing')} to work on`, adviceList(t.improvements)))
  }

  if (q && r.answers.length) {
    const rows = el('ol', 'qrows'); rows.classList.toggle('dense', r.answers.length > 8)
    rows.append(...r.answers.map((a) => {
      const li = el('li'); li.dataset.low = String(a.score < 50)
      const tr = el('div', 'track'); const i = el('i'); i.style.width = `${a.score}%`; tr.append(i)
      li.append(el('span', 'qn', `Q${a.qi + 1}`), clampEl('span', 'qt', 1, a.question), tr, el('span', 'v', String(a.score)))
      return li
    }))
    const avgs = el('div', 'avgs')
    for (const k of ['relevance', 'directness', 'completeness', 'accuracy']) { const sp = el('span', null, `${k[0].toUpperCase()}${k.slice(1)}`); sp.append(el('b', null, `${avg(r.answers, k)}/5`)); avgs.append(sp) }
    add('Q&A', 'Scores', slideEl('Q&A', `Your answers scored ${q.score}`, [rows, avgs]), q.score)

    r.answers.forEach((a, k) => {
      const said = el('div', 'said')
      const many = a.turns.length > 1
      a.turns.forEach((tn, j) => {
        if (tn.kind === 'followup') said.append(clampEl('p', 'fq', 1, `Follow-up: ${tn.question}`))
        said.append(el('span', 'who', j === 0 ? 'You said' : 'You answered'))
        said.append(clampEl('p', null, many ? 2 : 6, tn.skipped ? 'Skipped' : (tn.answer || 'No answer heard')))
      })
      const left = el('div', 'stack-16'); left.append(said)
      const n = a.notes
      if (n?.better) { const b = el('div', 'better'); b.append(el('h3', null, 'Say it better'), clampEl('p', null, 4, n.better)); left.append(b)
      } else if (a.note) left.append(clampEl('p', 'lead', 4, a.note))
      const right = el('div', 'verdicts')
      const block = (kind, title, ic, items) => {
        if (!items.length) return null
        const d = el('div', `vb ${kind}`); const h = el('h3'); h.append(icon(ic), document.createTextNode(title)); d.append(h)
        const ul = el('ul'); ul.append(...items); d.append(ul); return d
      }
      if (n) {
        right.append(...[
          block('good', 'What worked', 'covered', n.good.slice(0, 2).map((g) => clampEl('li', null, 2, g.why || g.quote))),
          block('wrong', 'What was wrong', 'wrong', n.wrong.slice(0, 2).map((w) => { const li = el('li'); li.append(clampEl('q', null, 1, w.quote), clampEl('span', 'why', 2, w.correction)); return li })),
          block('missing', 'What was missing', 'plus', n.missing.slice(0, 3).map((x) => clampEl('li', null, 1, x)))
        ].filter(Boolean))
      }
      const grid = el('div', 'qslide'); grid.append(left, right)
      const sl = slideEl(`Q&A, question ${a.qi + 1} of ${r.answers.length}`, a.question, grid, { q: true })
      const chip = el('span', 'chip', String(a.score)); sl.querySelector('.top-row').append(chip)
      add('Q&A', `Q${a.qi + 1} ${a.question}`, sl, a.score, true)
    })
    if (q.improvements?.length) add('Q&A', 'Improve your answers', slideEl('Q&A', 'Better answers next time', adviceList(q.improvements)))
  }

  // Next: one thing to focus on, and the ways on.
  {
    const top = (t?.improvements || [])[0] || (q?.improvements || [])[0]
    const body = el('div', 'endslide')
    if (top) { const f = el('div', 'focus'); f.append(el('span', 'l', 'Focus on one thing'), clampEl('span', 't', 2, top.title.replace(/[.]$/, '')), clampEl('span', 'h', 3, top.how)); body.append(f) }
    const acts = el('div', 'actions')
    const btn = (cls, label, fn, ic) => { const b = el('button', `btn ${cls}`); b.type = 'button'; if (ic) b.append(icon(ic)); b.append(document.createTextNode(label)); b.onclick = fn; return b }
    acts.append(
      btn('primary', 'Practise again', () => $('again').click()),
      btn('secondary', 'Full report', () => $('db-report').click(), 'report'),
      btn('secondary', 'Save PDF', () => savePdf(), 'download'),
      btn('secondary', 'New topic', () => $('new-topic').click())
    )
    body.append(acts)
    add('Next', 'Next', slideEl('Next', 'Ready for another run?', body))
  }

  // Number the slides, then the outline on the side.
  list.forEach((x, k) => { x.el.querySelector('.count').textContent = `${k + 1} / ${list.length}` })
  $('fs').replaceChildren(...list.map((x) => x.el))
  const nav = []; let section = ''
  list.forEach((x, k) => {
    if (x.section !== section && x.section !== 'Overview' && x.section !== 'Next') { section = x.section; nav.push(el('li', 'sep', section)) }
    const li = el('li'); const b = el('button'); b.type = 'button'
    b.append(el('span', 'on', String(k + 1)), x.question ? txt('span', 't', x.title) : el('span', 't', x.title), el('span', 'sc', x.score != null ? String(x.score) : ''))
    b.onclick = () => debriefSlides(k)
    li.append(b); nav.push(li); x.nav = b
  })
  $('outline').replaceChildren(...nav)
  db.slides = list
}

// ---- 4. Feedback: the talk and the Q&A on two tabs, a spoken summary, a PDF --------------------
async function runReview () {
  const s = state.session
  show('feedback')
  $('review').hidden = true
  $('review-progress').hidden = false
  try {
    await reviewStream([progress($('review-progress'), reviewSteps(s))])
    openDebrief()
  } catch (e) { showError(`The review stopped: ${e.message}`) }
}

const NAMES = { content: 'Content', structure: 'Structure', clarity: 'Clarity', delivery: 'Delivery', answers: 'Answers' }
const MODES = { present: 'Talk + Q&A', talk: 'Talk only', qa: 'Q&A only' }

function selectTab (name) {
  state.tab = name
  for (const [t, b] of [['talk', 'tab-talk-btn'], ['qa', 'tab-qa-btn']]) {
    const on = t === name
    $(b).setAttribute('aria-selected', String(on)); $(b).tabIndex = on ? 0 : -1
    $(`tab-${t}`).classList.toggle('off', !on)
  }
}
$('tab-talk-btn').onclick = () => selectTab('talk')
$('tab-qa-btn').onclick = () => selectTab('qa')
$('tabs').addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
  const next = state.tab === 'talk' ? 'qa' : 'talk'; selectTab(next); $(`tab-${next}-btn`).focus(); e.preventDefault()
})

function renderReview () {
  const r = state.session.review
  if (!r || r.version !== 2) return runReview() // a report from an earlier version is written again
  show('feedback')
  fillReport()
}
/** Fill the full report (also what Save PDF prints, from any screen). */
function fillReport () {
  const s = state.session; const r = s.review
  $('review-progress').hidden = true
  $('review').hidden = false
  $('overall').textContent = r.overall
  const prev = r.history.at(-1)
  $('delta').textContent = prev ? `${r.overall - prev.score >= 0 ? '+' : ''}${r.overall - prev.score} since last time` : 'First session on this topic'
  $('headline').textContent = r.headline
  const pts = [...r.history.map((h) => h.score), r.overall]
  const spark = $('spark'); spark.toggleAttribute('hidden', pts.length < 2)
  if (pts.length >= 2) {
    const xy = pts.map((v, i) => [4 + (i * 152) / (pts.length - 1), 28 - (v / 100) * 24])
    const ns = 'http://www.w3.org/2000/svg'
    const line = document.createElementNS(ns, 'polyline'); line.setAttribute('points', xy.map((p) => p.map(Number).join(',')).join(' '))
    const dot = document.createElementNS(ns, 'circle'); dot.setAttribute('cx', String(Number(xy.at(-1)[0]))); dot.setAttribute('cy', String(Number(xy.at(-1)[1]))); dot.setAttribute('r', '3')
    spark.replaceChildren(line, dot)
  }
  $('play-summary').hidden = !r.spokenAudio
  $('print-title').textContent = `Coach report: ${s.topic}`
  $('print-meta').textContent = `${new Date(s.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}, ${MODES[s.mode] || ''}, ${s.audience} audience`

  const hasTalk = !!r.talk; const hasQa = !!r.qa
  $('tabs').hidden = !(hasTalk && hasQa)
  $('tab-talk').hidden = !hasTalk; $('tab-qa').hidden = !hasQa
  $('talk-score').textContent = hasTalk ? String(r.talk.score) : ''
  $('qa-score').textContent = hasQa ? String(r.qa.score) : ''
  document.body.classList.toggle('both-tabs', hasTalk && hasQa)
  selectTab(hasTalk && hasQa ? (state.tab === 'qa' ? 'qa' : 'talk') : hasTalk ? 'talk' : 'qa')
  if (hasTalk) renderTalk(s, r)
  if (hasQa) renderQa(s, r)
}

function criterionRow (c, why) {
  const li = el('li')
  const track = el('div', 'track'); const fill = el('div'); fill.style.width = `${c.score}%`; track.append(fill)
  li.append(el('span', 'name', NAMES[c.key] || c.key), track, el('span', 'val', String(c.score)))
  if (why) li.append(why)
  return li
}
function improveItems (list) { return (list || []).map((i) => { const li = el('li'); li.append(txt('span', 't', i.title.replace(/[.]$/, '')), txt('span', 'h', i.how)); return li }) }
function deliveryBox (title, m) {
  if (!m) return null
  const box = el('div', 'box'); const t = el('table'); t.append(el('caption', null, title))
  const row = (k, v) => { const tr = el('tr'); tr.append(el('th', null, k), el('td', null, v)); t.append(tr) }
  row('Pace', `${m.wpm} wpm (${m.pace[0]} to ${m.pace[1]})`)
  row('Fillers', `${m.fillers} (${m.fillersPerMin} a min)`)
  if (m.fillerCounts.length) row('Most used', m.fillerCounts.slice(0, 3).map(([w, n]) => `${w} x${n}`).join(', '))
  row('Pauses of 2 s+', String(m.longPauses))
  if (m.targetSec) row('Length', `${fmt(m.durationSec)} of ${fmt(m.targetSec)}`)
  if (m.startSec != null) row('Time to answer', `${m.startSec} s`)
  box.append(t); return box
}

function renderTalk (s, r) {
  const t = r.talk; const m = r.delivery.talk
  const best = Math.max(...t.criteria.map((c) => c.score))
  $('criteria').replaceChildren(...t.criteria.map((c) => {
    const why = el('p', 'why'); why.dataset.content = ''
    if (c.key === 'delivery') { if (m) why.textContent = `${m.wpm} wpm, ${m.fillers} filler${m.fillers === 1 ? '' : 's'}, ${m.longPauses} long pause${m.longPauses === 1 ? '' : 's'}, ${fmt(m.durationSec)} of ${fmt(m.targetSec)}` } else { why.append(c.comment || ''); if (c.quote) { why.append(' '); why.append(txt('q', null, c.quote)) } }
    const li = criterionRow(c, why); li.dataset.best = String(c.score === best); return li
  }))
  $('improve').replaceChildren(...improveItems(t.improvements))
  $('coverage').replaceChildren(...t.keyPoints.map((k) => {
    const li = el('li'); li.dataset.s = k.status
    li.append(icon(k.status), txt('span', null, k.point), el('span', 'st', { covered: 'Covered', partial: 'Partial', missed: 'Missed' }[k.status]))
    if (k.quote) { const q = el('q', 'qt', k.quote); q.dataset.content = ''; li.append(q) } else if (k.status !== 'covered' && k.detail) li.append(txt('span', 'qt', k.detail))
    return li
  }))
  $('issues-wrap').hidden = !t.accuracyIssues.length
  $('issues').replaceChildren(...t.accuracyIssues.map((x) => { const li = el('li'); li.append(txt('q', null, x.quote), txt('span', 'fix', x.issue)); return li }))
  $('slides-wrap').hidden = !t.slides?.length
  if (t.slides?.length) {
    const total = t.slides.reduce((n, x) => n + x.sec, 0) || 1
    const max = Math.max(...t.slides.map((x) => x.sec))
    $('slidebars').replaceChildren(...t.slides.map((x) => {
      const li = el('li'); const track = el('div', 'track'); const fill = el('div'); fill.style.width = `${(x.sec / max) * 100}%`; track.append(fill)
      li.append(el('span', 'name', `Slide ${x.page}`), track, el('span', 'val', `${fmt(x.sec)}`), el('span', 'pct', `${Math.round((x.sec / total) * 100)}%`))
      return li
    }))
  }
  $('delivery-talk').replaceChildren(...[deliveryBox('Talk', m)].filter(Boolean))
  $('review-transcript').replaceChildren(...transcriptNodes(s.presentation))
}

function renderQa (s, r) {
  const q = r.qa; const m = r.delivery.answers
  const rows = [
    { key: 'answers', score: q.answers, why: `${r.answers.length} question${r.answers.length === 1 ? '' : 's'}: relevance ${avg(r.answers, 'relevance')}, directness ${avg(r.answers, 'directness')}, completeness ${avg(r.answers, 'completeness')}, accuracy ${avg(r.answers, 'accuracy')} out of 5` },
    ...(m ? [{ key: 'delivery', score: q.delivery, why: `${m.wpm} wpm, ${m.fillers} filler${m.fillers === 1 ? '' : 's'}, ${m.startSec} s before answering on average` }] : [])
  ]
  const best = Math.max(...rows.map((c) => c.score))
  $('qa-criteria').replaceChildren(...rows.map((c) => { const why = el('p', 'why', c.why); why.dataset.content = ''; const li = criterionRow(c, why); li.dataset.best = String(c.score === best); return li }))
  $('qa-improve').replaceChildren(...improveItems(q.improvements))
  $('qcards').replaceChildren(...r.answers.map(questionCard))
  $('delivery-qa').replaceChildren(...[deliveryBox('Answers', m)].filter(Boolean))
}

/** One question: what was asked, what you said, then what worked, what was wrong, what was missing
 * and a stronger answer. */
function questionCard (a) {
  const card = el('article', 'qcard')
  const head = el('div', 'qhead')
  head.append(el('span', 'qn', `Q${a.qi + 1}`), txt('p', 'qq', a.question), el('span', 'qs', String(a.score)))
  card.append(head)
  const ex = el('div', 'exchange')
  for (const t of a.turns) {
    if (t.kind === 'followup') ex.append(txt('p', 'fq', `Follow-up: ${t.question}`))
    const row = el('div', 'said')
    const p = txt('p', 'ans', t.skipped ? 'Skipped' : (t.answer || 'No answer heard'))
    row.append(el('span', 'who', 'You said'), p)
    if (t.audio) {
      const b = el('button', 'icon-btn small no-print'); b.type = 'button'; b.setAttribute('aria-label', 'Play your answer'); b.append(icon('play'))
      b.onclick = () => play(t.audio).catch((e) => showError(e.message))
      row.append(b)
    }
    ex.append(row)
  }
  card.append(ex)
  const n = a.notes
  const block = (kind, title, ic, items) => {
    if (!items.length) return null
    const d = el('div', `verdict ${kind}`)
    const h = el('h3'); h.append(icon(ic), document.createTextNode(title)); d.append(h)
    const ul = el('ul'); ul.append(...items); d.append(ul); return d
  }
  const blocks = n ? [
    block('good', 'What worked', 'covered', n.good.map((g) => { const li = el('li'); li.append(txt('q', null, g.quote), txt('span', 'why', g.why)); return li })),
    block('wrong', 'What was wrong', 'wrong', n.wrong.map((w) => { const li = el('li'); li.append(txt('q', null, w.quote), txt('span', 'why', w.correction)); return li })),
    block('missing', 'What was missing', 'plus', n.missing.map((x) => txt('li', null, x))),
    n.better ? block('better', 'Say it better', 'better', [txt('li', 'better-text', n.better)]) : null
  ].filter(Boolean) : []
  if (!blocks.length) { const note = txt('p', 'note', a.note || ''); card.append(note) } else card.append(...blocks)
  if (a.expected) { const src = el('p', 'source'); src.append(el('span', 'who', 'From the sources'), txt('span', null, a.expected)); card.append(src) }
  const mini = el('div', 'mini')
  for (const k of ['relevance', 'directness', 'completeness', 'accuracy']) { const sp = el('span', null, `${k[0].toUpperCase()}${k.slice(1)} `); sp.append(el('b', null, `${a[k]}/5`)); mini.append(sp) }
  card.append(mini)
  return card
}
const avg = (list, k) => (list.reduce((n, a) => n + a[k], 0) / list.length).toFixed(1)

$('play-summary').onclick = () => openDebrief({ speak: true })

// The report as a PDF: the browser's print dialog, with "Save as PDF", on a light, paper layout that
// holds both tabs, every answer and the transcript.
let titleBefore = ''
window.addEventListener('beforeprint', () => {
  titleBefore = document.title
  if (state.session?.review) { fillReport(); document.title = `Coach report, ${state.session.topic}, ${new Date(state.session.createdAt).toISOString().slice(0, 10)}` }
  $('transcript-fold').open = true
})
window.addEventListener('afterprint', () => { document.title = titleBefore || 'Presentation coach' })
function savePdf () { if (state.session?.review) fillReport(); window.print() }
$('save-pdf').onclick = savePdf

$('again').onclick = async () => {
  try { const s = await post('/api/sessions', { from: state.session.id }); setSession(s); s.mode === 'qa' ? openQA() : openPresent() } catch (e) { showError(e.message) }
}
$('new-topic').onclick = () => { history.replaceState(null, '', location.pathname); state.session = null; state.files = []; renderFiles(); loadPacks(); $('topic').value = ''; $('notes').value = ''; show('topic'); wizPage(0) }

// ---- history -------------------------------------------------------------------------------------
$('history-btn').onclick = async () => {
  $('drawer').hidden = false
  $('drawer-close').focus()
  try {
    const { sessions } = await api('/api/sessions')
    $('history-empty').hidden = sessions.length > 0
    const date = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    $('history').replaceChildren(...sessions.map((x) => {
      const li = el('li'); const b = el('button'); b.type = 'button'
      b.append(txt('span', 'tp', x.topic), el('span', 'meta', `${date(x.createdAt)}, ${MODES[x.mode] || 'Talk + Q&A'}`), el('span', `sc${x.score == null ? ' none' : ''}`, x.score == null ? 'Open' : String(x.score)))
      b.onclick = () => { $('drawer').hidden = true; resume(x.id) }
      li.append(b); return li
    }))
  } catch (e) { showError(e.message) }
}
const closeDrawer = () => { $('drawer').hidden = true; $('history-btn').focus() }
$('drawer-close').onclick = closeDrawer
$('drawer').addEventListener('click', (e) => { if (e.target === $('drawer')) closeDrawer() })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('drawer').hidden) closeDrawer() })

/** Open a session where it stopped. */
async function resume (id) {
  try {
    stopPlaying(); mic.onFrame = null
    const s = await api(`/api/sessions/${id}`)
    setSession(s)
    if (s.stage === 'done' && s.review) return openDebrief({ speak: false })
    if (s.stage === 'review') return runReview()
    if (!s.study) return runStudy()
    if (s.mode === 'qa' || s.qa?.turns?.some((t) => t.answer)) return openQA()
    return openPresent()
  } catch (e) { showError(e.message); show('topic') }
}

// ---- start -------------------------------------------------------------------------------------
show('topic')
wizPage(0)
renderSteppers()
requestAnimationFrame(() => { const c = document.querySelector('.faces canvas'); if (c) { const o = new IntersectionObserver(() => drawDots(c, { mode: 'idle', t: 0.6, lv: 0, me: 0 })); o.observe(c) } })
loadPacks()
renderStudyButton()
pollStatus()
if (location.hash.length > 1) resume(location.hash.slice(1))
