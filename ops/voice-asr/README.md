# Local Voice ASR Service

Private bilingual Russian/English speech-to-text service with an OpenAI-compatible transcription endpoint. The implementation is intentionally small: Python standard-library HTTP handling, ffmpeg audio normalization, and a lazily loaded local ASR backend. Python 3.10+ and ffmpeg are required.

## API

- `POST /v1/audio/transcriptions`
  - multipart fields: `file`, `model`, `language`, `response_format`
  - response formats: `json`, `text`, `verbose_json`
  - accepts the compatibility model aliases `gigaam` and `whisper-1`, plus the configured model name; other model names are rejected rather than silently routed
  - accepts Russian and English language hints (`ru`, `en`, including regional forms such as `en-US`); omit `language` or use `auto` for mixed speech
  - maximum audio upload: 25 MiB (`413`), with a bounded 64 KiB multipart envelope
  - maximum audio duration: 600 seconds
  - one conversion+inference job at a time; concurrent requests wait for the same serialized engine
- `GET /healthz`
  - returns `{ ok, model, backend, loaded, idleSec, rssMiB }`
  - unauthenticated because it exposes no transcript, path, host, or user data

If `ASR_BEARER_TOKEN` is set, transcription requests must send `Authorization: Bearer <token>`. Comparison uses `hmac.compare_digest`. Keep the token in the operator-owned environment file, never in this repository.

## Default backend: GigaAM-v4 through transcribe.cpp

Defaults:

- `ASR_BACKEND=gigaam-v4`
- `ASR_MODEL=gigaam-v4-e2e-rnnt`
- `ASR_GIGAAM_MODE=native`
- model file: `~/.local/share/darkfactory/models/gigaam-v4-e2e-rnnt-Q8_0.gguf`
- native library: `~/.local/lib/libtranscribe.so`

The native adapter uses the transcribe.cpp C API. This is the preferred mode because the model session is genuinely warm after the first request and is freed after `IDLE_UNLOAD_SEC` (default: 300). GigaAM-v4 GGUF handles audio beyond its 25-second training window through overlapping windows inside transcribe.cpp.

Required artifacts are installed explicitly by the operator; the service never downloads model weights at runtime:

1. Build the Zapformer-enabled `70sh1/transcribe.cpp` branch `gigaam-v4` with `-DTRANSCRIBE_BUILD_SHARED=ON`.
2. Install `libtranscribe.so` together with its sibling shared ggml objects under `~/.local/lib`; keep the sibling files in the same directory and point `ASR_TRANSCRIBE_LIB` at the transcribe library if a different directory is used.
3. Install `gigaam-v4-e2e-rnnt-Q8_0.gguf` in the model directory, or set `ASR_MODEL_PATH`.
4. Expected Q8_0 SHA256: `debd6179b9948beba5c60c0944285e577f732610dd50dee1233884e4b46e3e29`.

### Process-scoped CLI mode

Set `ASR_GIGAAM_MODE=cli` only on hosts that cannot build the shared library. The adapter invokes `ASR_TRANSCRIBE_BIN` (default `transcribe-cli`) as an argv array with no shell and no stdin. Because this CLI is process-scoped, it does not keep a warm resident model between requests; use native mode when idle warm-cache behavior matters.

## Optional onnx-asr backend

Set:

```sh
ASR_BACKEND=onnx-asr
ASR_MODEL=gigaam-v3-e2e-rnnt
```

`requirements.txt` pins `onnx-asr[cpu,hub]==0.12.0` for this fallback. The adapter sets `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` unless the operator explicitly configures otherwise, so a missing cache fails closed instead of silently downloading at request time. Audio up to 25 seconds uses the plain recognizer. Longer audio loads Silero VAD through onnx-asr and joins the returned speech segments in order. The configured model is loaded lazily and dereferenced on idle unload. When a backend does not expose alignment, `verbose_json` uses one transparent whole-input segment rather than fabricated word timestamps.

## Audio conversion and resource isolation

Every upload is written to a fresh `0700` temporary directory. ffmpeg is invoked only as an argv array with `-nostdin` and stdin redirected to `/dev/null`; no shell is used. Output is capped just beyond the accepted duration so compressed input cannot expand without bound, then normalized to 16 kHz mono float32 WAV. The directory is removed in a `finally` path after conversion and inference.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `ASR_HOST` | `127.0.0.1` | bind address; keep loopback behind the operator-approved private HTTPS proxy |
| `ASR_PORT` | `44130` | bind port |
| `ASR_BEARER_TOKEN` | empty | optional bearer token for transcription requests |
| `ASR_BACKEND` | `gigaam-v4` | `gigaam-v4` or `onnx-asr` |
| `ASR_MODEL` | `gigaam-v4-e2e-rnnt` | logical model identifier |
| `ASR_MODEL_DIR` | `~/.local/share/darkfactory/models` | model directory for default GGUF lookup |
| `ASR_MODEL_PATH` | derived from `ASR_MODEL` | exact GGUF path |
| `ASR_GIGAAM_MODE` | `native` | `native` or `cli` |
| `ASR_TRANSCRIBE_LIB` | `~/.local/lib/libtranscribe.so` | transcribe.cpp shared library |
| `ASR_TRANSCRIBE_BIN` | `transcribe-cli` | CLI fallback executable |
| `IDLE_UNLOAD_SEC` | `300` | idle seconds before model unload; `0` disables the timer |
| `TRANSCRIBE_BACKENDS` | `cpu` in the service template | transcribe.cpp backend mask; CPU is pinned for the low-RAM target |

## systemd user service

`ops/local/df-voice-asr.service.in` is a template. Substitute `@PYTHON@` and `@REPO@` during the operator-controlled installation. The unit binds loopback port 44130, applies `MemoryMax=900M`, uses a private tmpfs, and reads optional secrets only from an operator-owned environment file outside the repository. Installation does not happen from tests or build steps.

## Offline verification

```sh
python3 -B -m unittest discover -s ops/voice-asr -p test_voice_asr.py -v
node --test ops/voice-asr/voice-asr.test.mjs
```

The tests use fake backends and fake ffmpeg runners. They do not download model weights, require onnx-asr, or contact a network service.
