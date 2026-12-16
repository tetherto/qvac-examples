# Credits

## Models (downloaded by the QVAC SDK on first use, not in this repository)

- **TranscribePsy2** (TranscribePsy2-0.6B, the 8-bit GGUF from [qvac/TranscribePsy2-0.6B-ggufs](https://huggingface.co/qvac/TranscribePsy2-0.6B-ggufs), loaded by URL) hears the speaker. It is licensed by Tether Data, S.A. de C.V. under the Apache 2.0 licence. It is a version of NVIDIA's [parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The models used to relabel its training data, and the licences of that data, are listed on the [model card](https://huggingface.co/qvac/TranscribePsy2-0.6B-ggufs).
- **Qwen3.5 9B and Qwen3.5 4B** (`QWEN3_5_9B_MULTIMODAL_Q4_K_M`, `QWEN3_5_4B_MULTIMODAL_Q4_K_M`) coach. By the Qwen team, Apache 2.0 ([model card](https://huggingface.co/Qwen/Qwen3.5-9B)). The SDK downloads the GGUF conversion by Unsloth. The optional Qwen3.6 35B-A3B (`COACH_MODEL=35b`) is also by the Qwen team.
- **EmbeddingGemma 300M** (`EMBEDDINGGEMMA_300M_Q8_0`) indexes the material and checks what the sources back. By Google DeepMind, provided under and subject to the [Gemma Terms of Use](https://ai.google.dev/gemma/terms) and the [Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy) ([model card](https://huggingface.co/google/embeddinggemma-300m)). The SDK downloads the GGUF conversion by Unsloth.
- **Supertonic 3** (`TTS_MULTILINGUAL_SUPERTONIC3_Q8_0`) is the coach's voice. By Supertone Inc. The model weights are released under the OpenRAIL-M licence, which restricts some uses ([model card and licence](https://huggingface.co/Supertone/supertonic-3)).

## Slide viewer

The slides are drawn by [pdf.js](https://github.com/mozilla/pdf.js), by Mozilla, Apache 2.0, installed from npm as `pdfjs-dist` and served from `node_modules`. Text is read from PDFs with [pdf-parse](https://www.npmjs.com/package/pdf-parse), MIT.

## Font

The interface uses Geist, by The Geist Project Authors, under the SIL Open Font License 1.1 (`public/assets/Geist-OFL.txt`).

## The coach's faces

The two faces in `public/assets/coach/` are short AI-generated video clips of fictional people, made for this demo; they do not show real people. The page labels the coach "AI".

## Web research

With web research on, the app reads articles from [Wikipedia](https://en.wikipedia.org) through the MediaWiki API, with a User-Agent that names this demo. Wikipedia text is available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); it is used on your machine for the session and each article is linked in the brief.

## Test fixtures

The test decks and notes in `scripts/fixtures/` (heat pumps, on-device AI, GPS) were written for this demo.
