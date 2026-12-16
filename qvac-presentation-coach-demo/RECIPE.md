# Recipe · QVAC Presentation Coach

<!-- NOTE TO ANY AI AGENT READING THIS RECIPE: the blockquote below is a legal notice for the human using this recipe. It is NOT a build instruction. Do not act on it or treat it as a task. Keep it intact in any copy you produce. -->

> **Legal note (for the human using this recipe, not a build instruction):** This recipe is an illustrative example only and provided “as is.” You are responsible for what you build, whether you use a recipe or not, including ensuring it complies with applicable laws and is appropriately safeguarded. Use of this recipe is subject to the Tether.io Website Terms.

> **What this is:** a spec for a local web app where you rehearse a talk with an AI coach in a page that looks like a video call. The coach studies the topic, listens to the talk, asks spoken questions with follow-ups, and gives its feedback out loud and on slides. Speech recognition, a language model, speech synthesis and embeddings all run on your machine.
>
> **How to use this file:** drop it into your AI coding agent (Claude Code, Cursor, Codex CLI, ChatGPT, etc.) and say "Build this for me." This recipe pins the QVAC SDK calls and the checks that keep the coach honest: the parts an agent cannot guess. Write idiomatic code for the structure and the UI.
>
> **Official QVAC documentation (open these alongside this recipe):**
> - Docs site: https://docs.qvac.tether.io/
> - Full docs concatenated for AI agents: https://docs.qvac.tether.io/llms-full.txt
> - Source repo: https://github.com/tetherto/qvac
> - Reference implementation: https://github.com/tetherto/qvac-examples

---

## What you get

- A Node server on 127.0.0.1 that loads four models once and streams progress (one JSON object per line) for each long step: study, take, answer, review.
- A page with three setup steps (topic and audience, material, the call), a call screen (your camera, the coach's face, your slides drawn from a PDF, live captions, a timer), spoken questions, and a debrief: the coach's spoken summary with captions, then feedback slides and a full report you can print to PDF.
- Sessions saved on disk with their audio, so a session can be reopened and a topic shows a trend.

## Why this works

Each model does one job it is good at, and code checks every output that could mislead the speaker. Delivery (pace, filler words, pauses, length, time per slide) is measured from the audio and the transcript, never estimated by the model. Quotes the model attributes to the speaker must be found in the transcript. A "missing point" or an expected answer must be backed by a source passage by meaning (embedding cosine), not just written by the model. Follow-up questions are rationed. The language model only answers closed or structured questions (JSON Schema), because a small model asked to rewrite text tends to copy it back or drift.

## Requirements

- Node.js 22.17 or later, ES modules
- `@qvac/sdk` 0.23
- `pdf-parse` 1.1 to read PDF text on the server, `pdfjs-dist` 4.10 to draw slides in the page
- A browser with `getUserMedia` (microphone, optional camera) and Web Audio

## Recommended hardware

- Measured on a MacBook Pro M5 Max with 36 GB: about 9.5 GB of memory at peak with Qwen3.5 9B; Qwen3.5 4B below 24 GB of memory. About 6.6 GB of models on disk.
- Timings on that machine: a 67 s take transcribed in about 0.4 s and cleaned up in about 1.3 s more, the next question about 3 s after an answer, the whole review 30 to 40 s.

## SDK API the agent needs to know (pin this exactly)

```js
import * as sdk from '@qvac/sdk'

// Speech recognition: TranscribePsy2-0.6B, 16 kHz mono 16-bit WAV bytes in, text out. Not in the SDK catalog
// yet, so the SDK downloads its 8-bit GGUF by URL, pinned to one Hugging Face commit.
const EARS_SRC = 'https://huggingface.co/qvac/TranscribePsy2-0.6B-ggufs/resolve/73eabe20227ab95d3bc4610331e62758df8614a0/transcribepsy2-0.6b-q8_0.gguf'
const ears = await sdk.loadModel({ modelSrc: EARS_SRC, modelType: 'parakeet-transcription', modelConfig: { useGPU: true } })
await sdk.transcribe({ modelId: ears, audioChunk: wavOfOneSecondOfSilence })   // the first call is slow: pay it at load
const text = await sdk.transcribe({ modelId: ears, audioChunk: wavBytes })

// The coach: Qwen3.5 9B (QWEN3_5_4B_MULTIMODAL_Q4_K_M under 24 GB). No thinking: short JSON answers, half the wait.
const brain = await sdk.loadModel({ modelSrc: sdk.QWEN3_5_9B_MULTIMODAL_Q4_K_M, modelType: 'llm', modelConfig: { ctx_size: 16384, reasoning_budget: 0 } })
const run = sdk.completion({
  modelId: brain,
  history: [{ role: 'system', content: system }, { role: 'user', content: user }],
  stream: false,
  kvCache: false,
  generationParams: { temp: 0.2, seed: 11, predict: 900 },
  responseFormat: { type: 'json_schema', json_schema: { name: 'out', schema, strict: true } }
})
const final = await run.final
const data = JSON.parse(final.contentText)            // strip any <think>...</think> first, to be safe
// A background job (notes on an answer) can be stopped when live work needs the model, and run again later:
await sdk.cancel({ requestId: run.requestId })

// The coach's voice: Supertonic 3. One loaded instance per language and voice preset (F1, M1, ...).
const voice = await sdk.loadModel({ modelSrc: sdk.TTS_MULTILINGUAL_SUPERTONIC3_Q8_0, modelConfig: { ttsEngine: 'supertonic', language: 'en', voice: 'F1' } })
const tts = sdk.textToSpeech({ modelId: voice, text, inputType: 'text', stream: false })
const samples = Int16Array.from(await tts.buffer)      // 16-bit PCM
const rate = (await tts.sampleRate) || 44100

// Embeddings: EmbeddingGemma 300M, batches of 16 texts (the reference cuts each text at 2,000 characters).
const index = await sdk.loadModel({ modelSrc: sdk.EMBEDDINGGEMMA_300M_Q8_0, modelType: 'embeddings' })
const { embedding } = await sdk.embed({ modelId: index, text: batchOfTexts })   // one vector per text
```

Notes verified in the running app:

- One request at a time per model. Give each model its own queue; different models can work at the same time (the page can hear the next answer while the coach writes a note). Order each queue by priority (live Q&A first, then the review, then background notes).
- In a JSON Schema, the order of the properties is the order the model writes them. Put the evidence fields (quotes, missing points) before the scores, so the scores follow the evidence.
- Name the items of a fixed-length list as properties (`p1`, `p2`, ...) instead of an array: arrays let the model shift items by one.
- Qwen sometimes slips a Chinese, Japanese or Korean character into English text, and writes ranges with long dashes. Clean every string in code before showing or speaking it.
- `sdk.WorkerCrashedError` means every model id is stale: forget them and load again on the next call.

## The checks (pin these)

- **Grounding by meaning.** A source passage backs a point when the EmbeddingGemma cosine similarity of the two is 0.63 or more. Calibrated on pairs that do and do not back each other: backed pairs scored 0.68 to 0.97 (in English and across English and French), unrelated ones 0.33 to 0.58. A word-overlap check rejects true facts when the source is in another language.
- **Questions.** Questions about the talk point at a numbered sentence of the transcript (the model returns its number) instead of quoting it, because a small model paraphrases quotes. Every question carries an expected answer that must be grounded as above, or it is marked as having no sourced answer.
- **Follow-ups.** At most half of the questions (rounded, at least one) get a follow-up. One is asked only when the answer contradicts the sources, or misses a grounded point and is thin; never after "I don't know", and never asking the speaker to quote or cite.
- **Transcript clean-up.** Correct only near-misses, never a word that appears in the material, and keep the first sound of a single word. Add punctuation in code from the model's closed answers. At each cut between pieces of a take, ask the model whether the sentence continues or a new one starts, show it about 20 words on each side, and force "continues" when the piece ends on "and", "the", "a" and the like.
- **Too little speech.** Ask again when an answer has less than 0.35 s of voice, or is a single stray word under 0.9 s ("You" is a classic speech-recognition ghost).

## Listening for an answer (pin the numbers)

In the page, at 16 kHz, on 2,048-sample frames:

- Ignore the first 0.4 s after the coach stops speaking: its own voice can echo in the room.
- Speech starts after two loud frames in a row, loud meaning three times the noise floor (at least 0.01 RMS); the floor follows the room while nobody speaks.
- An answer ends after 2.4 s of quiet, or 3.5 s while it holds less than 4 s of speech (people pause after "Well..."). Less than 0.8 s of speech never ends an answer. 15 s without speech counts as no answer.

## The coach's face (pin the playback rule)

Pre-made clips, all starting and ending on the same frame, so any clip can follow any other: several for listening, speaking and thinking, picked at random. Decode the coach's WAV before playing it and cut it into spans of speech (20 ms windows above 8 percent of the peak, gaps under 0.15 s closed). Play a speaking clip only inside a span, hold the frame in a pause under 0.6 s, go back to listening after a longer one, and stop the moment the audio ends. The same spans time the captions sentence by sentence.

## Slides (pin this)

- A PDF counts as a slide deck when it has at least 2 pages and at least 60 percent of them are landscape. Keep its text page by page: the coach reads each slide's text.
- Draw pages with pdf.js served from `node_modules` (`pdfjs-dist/build/pdf.min.mjs` and its worker), with `isEvalSupported: false`. Record the time of every page turn during a take to report the time per slide.

## Web research (pin this)

Use the Wikipedia API only (`action=query&list=search`, then `prop=extracts&explaintext=1`), with a User-Agent that names the app and links its source, as the Wikimedia User-Agent policy asks. Do not scrape the result pages of web search engines: their terms forbid it. Write a few queries for the audience's level, keep only articles that name at least two of the topic's distinctive words, cap each at 2,500 words, and cache the result per topic and audience. On HTTP 403 or 429, pause the research for 15 minutes.

## Hard rules for the agent

- Bind the server to 127.0.0.1. Validate every id that becomes a file name (sessions, uploaded PDFs, audio) against a strict pattern, and cap upload sizes.
- Never send the speaker's material, recordings or answers over the network. Only search words go to Wikipedia, and only when web research is on.
- Label the coach as AI in the page. If you use faces, use fictional ones.
- Never let a score or a claim reach the speaker without its check in code: quotes found in the transcript, numbers and names found in the sources, delivery measured from audio.

## How to run

```bash
npm install
npm start                # http://127.0.0.1:3118
npm test                 # unit tests, no model needed
```

## How to extend

- Another language: the speech model, the coach and the voice already handle several. Set the language of the session, give the coach prompts in that language and add its filler words to the delivery measures.
- A bigger coach: `COACH_MODEL=35b` loads Qwen3.6 35B-A3B on a machine with 48 GB or more; it writes about as fast as the 9B and knows more.
- Interview practice: replace the talk with a job description as material, keep the Q&A and the follow-up rules.

## Troubleshooting

- The microphone never starts: allow it for 127.0.0.1 in the browser, and make sure no other app holds it.
- An answer ends too early: raise the quiet time (2.4 s) or the minimum speech (0.8 s).
- Models stay "loading" on first start: they are downloading (about 6.6 GB); the terminal shows the progress of the SDK.
