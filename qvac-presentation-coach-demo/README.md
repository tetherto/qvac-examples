# QVAC Presentation Coach Demo

<picture>
  <source media="(prefers-color-scheme: dark)"  srcset="docs/badges/built-with-qvac-dark-mode-landscape.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/badges/built-with-qvac-light-mode-landscape.svg">
  <img alt="Built with QVAC" src="docs/badges/built-with-qvac-light-mode-landscape.svg" width="200">
</picture>

Rehearse a talk with an AI coach in a page that looks like a video call, on your own machine. The coach studies your topic, listens while you present with your slides, asks you spoken questions and follows up when an answer misses a point. At the end it gives you the short version face to face, then walks you through your scores on a few slides.

Four models run through **`@qvac/sdk`**: **TranscribePsy2** hears you, **Qwen3.5** reads and coaches, **Supertonic 3** gives the coach its voice and **EmbeddingGemma** indexes what the coach studies. No cloud, no API keys. Web research, when you leave it on, reads Wikipedia.

## What you get

- **Setup on three short pages.** Your topic, the format (talk and Q&A, talk only, or Q&A only) and how expert the audience is; then your material (slides, script or notes as PDF, txt or md, dropped in or pasted) and reference files for the coach; then the coach's face, the length of the talk and the number of questions (1 to 20).
- **The coach studies first.** It indexes your material and, if you want, up to 8 Wikipedia articles found for your audience, then writes a brief: a summary, the key points to cover, what lies beyond your material and the sources it read.
- **A call to present in.** Your slides are shown from your PDF (arrows, Page Up and Page Down, or a clicker turn them), your camera and the coach sit beside them, and live captions show what you say. When you stop, you get the length, your pace, your filler words and long pauses, and the transcript.
- **Spoken questions.** The coach asks each question out loud and listens. An answer ends after a short silence or when you click "Done answering". A follow-up comes only when your answer contradicts the sources or misses a point they state, never after "I don't know", and for at most half of the questions.
- **Feedback.** The coach sums up out loud, with captions, then shares slides: your overall score, the talk's scores with quotes from your own words, the key points you covered or missed, your delivery, three things to work on, and one card per question with what worked, what was wrong, what was missing and a better answer. The full report has everything, and **Save PDF** prints it.
- **History.** Every session is kept on your disk with its scores, so you can see your trend on a topic.

## How it works

1. **Study.** Your files are sent to the server on your machine, read and split into passages; EmbeddingGemma embeds them. With web research on, Qwen3.5 writes search queries suited to the audience (basics and examples for novices, how it works for an intermediate audience, data and limits for experts), the app searches Wikipedia through its API and keeps the articles that are really about your topic. Qwen3.5 then writes the brief from the passages that match each angle.
2. **Present.** The microphone records 16 kHz audio in the page. When you stop, the take is cut at pauses and each piece is transcribed by TranscribePsy2. The clean-up corrects only words the speech model clearly mis-heard (your material's own terms are restored first), adds punctuation, and decides at each cut whether the sentence goes on; your words are never rewritten.
3. **Measure in code.** Pace, filler words, pauses, length and time per slide are measured from the audio and the transcript, never estimated by a model.
4. **Questions and answers.** Qwen3.5 writes questions about what you said and what the sources state, each with a sourced expected answer. Your answer is transcribed and judged against the sources; a point counts as backed by a source only when their EmbeddingGemma cosine similarity is 0.63 or more. Notes on each answer are written in the background while the next question is asked, and they are cancelled and run again later if live work needs the model.
5. **Feedback.** Scores combine the model's grades with the measures. Supertonic 3 reads the spoken summary, and the coach's face is driven by the speech in that audio, so it talks only while the voice does.

## Why local AI matters here

A rehearsal is the part of a talk you do not want to share: an unreleased product, numbers before they are public, a pitch you are still unsure of, your voice stumbling through it. Here your recordings, your slides and your notes stay on your machine, in `data/` next to the app. With web research off, the app needs no network once the models are downloaded.

## Recommended hardware

- Tested on a MacBook Pro M5 Max with 36 GB of memory, in Chrome. The QVAC SDK also runs on Windows and Linux, but this demo was only tried on macOS.
- Memory: about 9.5 GB at peak with Qwen3.5 9B (measured on a full session). On a machine with less than 24 GB of memory the coach uses Qwen3.5 4B instead. 16 GB is the recommended minimum.
- Disk: about 6.6 GB of models, downloaded once by the SDK into `~/.qvac/models`: Qwen3.5 9B (5.5 GB, or 2.6 GB for the 4B), TranscribePsy2 (715 MB), EmbeddingGemma (313 MB) and Supertonic 3 (121 MB).
- Measured on that Mac: the study with web research takes about 14 s, a one-minute take is transcribed and cleaned in about 1.6 s, the first questions are ready about 5 s after you stop, the next question about 3 s after an answer, and the feedback 30 to 40 s after the last answer.
- A microphone. A camera is optional.

## Requirements

- Node.js 22.17 or later
- `@qvac/sdk` 0.23 (installed by `npm install`)
- For `npm run e2e` only: macOS (it speaks with the system's `say` voices) and `ffmpeg`

## Install & run

```bash
npm install
npm start                   # http://127.0.0.1:3118
```

The first start downloads the four models (about 6.6 GB); the page shows each one as it becomes ready. Open the address in Chrome and allow the microphone and, if you want, the camera.

Options, as environment variables:

- `PORT`: another port than 3118
- `COACH_MODEL=4b|9b|35b`: pick the coach model (Qwen3.6 35B-A3B, offered on machines with 48 GB or more)
- `COACH_VOICE`: force one Supertonic voice preset for every face (`F1`, `M1`, ...)
- `COACH_DATA`: where sessions are kept (default `data/`)
- `COACH_LOG=0`: no log lines in the terminal

## Tests

```bash
npm test                    # unit tests, no model needed
npm run e2e                 # a full session through the API, with the server running (macOS)
```

`npm run e2e` speaks a test talk about heat pumps with a macOS voice, answers the coach's questions from a pool of answers (one deliberately vague, to draw a follow-up), and prints what each step took, the transcript accuracy against the text that was spoken and the scores. Add `--mode talk|qa`, `--web off` or `--n 3` (number of questions).

## Project structure

```
qvac-presentation-coach-demo/
  server.js            HTTP server on 127.0.0.1: sessions, study, takes, answers, review (streamed progress)
  lib/models.mjs       the four models, one queue each, urgent work first, background jobs cancelled when needed
  lib/coach.mjs        study, brief, questions, judging answers, notes, grading and advice
  lib/transcript.mjs   vocabulary, punctuation and joints between pieces of a take
  lib/web.mjs          Wikipedia research (search and articles)
  lib/audio.mjs        WAV reading and writing, speech and pause detection, cutting a take
  lib/delivery.mjs     pace, filler words, pauses and their scores
  lib/text.mjs         reading files and PDF pages, passages, quote checks
  lib/store.mjs        sessions on disk
  public/              the page: setup, call, debrief and slides, report (index.html, app.js, styles.css)
  public/assets/coach/ the coach's two faces: short video clips for listening, speaking and thinking
  scripts/             unit tests, the end-to-end run and its fixtures (two test decks and notes)
  data/                created at run time, not in git: sessions with their audio, the research cache
  CREDITS.md           the models, the font, the slide viewer and the coach's faces
```

## Data and licences

- **Code:** Apache 2.0 ([LICENSE](./LICENSE)).
- **Models** (downloaded by the SDK on first use, not in this repository), each under its own licence. See [CREDITS.md](./CREDITS.md):
  - TranscribePsy2, by Tether Data, Apache 2.0; a version of NVIDIA's Parakeet-TDT-0.6B-v3 (CC BY 4.0).
  - Qwen3.5, by the Qwen team, Apache 2.0.
  - EmbeddingGemma, by Google DeepMind, under the [Gemma Terms of Use](https://ai.google.dev/gemma/terms) and the [Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy).
  - Supertonic 3, by Supertone Inc., weights under the OpenRAIL-M licence, which carries use restrictions.
- **Coach faces:** AI-generated video clips of fictional people, made for this demo. They are labelled "AI" in the call.
- **Wikipedia articles** read during a session are under CC BY-SA. They are used on your machine for that session and linked in the brief.

## Known limits

- The coach is a 9B model running locally: a good rehearsal partner, not an expert in your field. Give it reference files for a specialist topic, and expect it to be generous on structure and clarity.
- The coach's face is a set of pre-made clips. The mouth moves while the voice speaks and stops when it stops, but it does not follow each word.
- The speech model drops most hesitation sounds ("um", "uh"), so the filler count rests mostly on words like "basically" and "you know".
- The live captions re-read the last seconds every 1.5 s; they are not word-by-word streaming.
- Slides: PDF only (export Keynote or PowerPoint to PDF). The coach reads the text of each slide, not images or charts. Scanned PDFs have no text to read.
- At each pause in a take the app decides whether the sentence goes on or a new one starts; it gets about 9 in 10 right, and when it is wrong your words are kept as the speech model wrote them.
- Web research reads English Wikipedia only. A topic Wikipedia does not cover gets few or no sources, and the brief says so.
- The page is in English.

## Privacy

Everything runs on your machine. The page talks to the server on 127.0.0.1 only. Your recordings, transcripts, files and scores are saved in `data/sessions/` (delete a folder there to delete a session). Two things use the network: the SDK downloads the models once, and with web research on, the app sends search words written from your topic to the Wikipedia API and reads the articles it returns. Your material, your voice and your answers are never sent.

## About this example

This is a prototype in the [QVAC examples](../README.md) collection, built to show speech recognition, a language model, speech synthesis and embeddings working together through the QVAC SDK. It is provided as-is, with no support, no warranty and no SLA. It is not maintained as a product, has not been security-audited, and should not be used with sensitive data in production. See [LICENSE](./LICENSE) for the full Apache 2.0 terms, including the disclaimer of warranty.

- **The feedback is a rehearsal aid.** It comes from a language model and from measures of your audio. It can be wrong, and it is not professional advice.
- **Use the models within their licences**, in particular the Gemma Terms of Use and Prohibited Use Policy for EmbeddingGemma and the OpenRAIL-M use restrictions for Supertonic 3.
- **The coach's faces are fictional.** Do not present them, or their voice, as a real person.

## License

Apache 2.0, see [LICENSE](./LICENSE). The models keep their own licences, see [CREDITS.md](./CREDITS.md).
