"""Local OpenAI-compatible audio transcription HTTP service."""

from __future__ import annotations

import contextlib
import email
import email.parser
import email.policy
import hmac
import json
import os
import pathlib
import resource
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import asr_engine

MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024
MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
MAX_DURATION_SEC = 600.0
# ffmpeg output is capped just beyond the accepted limit so compressed input
# cannot expand into an unbounded intermediate before the duration gate runs.
MAX_FFMPEG_OUTPUT_SEC = MAX_DURATION_SEC + 0.5
TARGET_SAMPLE_RATE = 16000
MODEL_COMPATIBILITY_ALIASES = {"gigaam", "whisper-1"}


@dataclass(frozen=True)
class ServiceConfig:
    host: str = "127.0.0.1"
    port: int = 44130
    bearer_token: str | None = None
    backend: str = asr_engine.DEFAULT_BACKEND
    model: str = asr_engine.DEFAULT_MODEL

    @classmethod
    def from_env(cls, env=None) -> "ServiceConfig":
        env = os.environ if env is None else env
        try:
            port = int(env.get("ASR_PORT", "44130"))
        except ValueError as exc:
            raise ValueError("ASR_PORT must be an integer") from exc
        if not 1 <= port <= 65535:
            raise ValueError("ASR_PORT must be between 1 and 65535")
        token = env.get("ASR_BEARER_TOKEN") or None
        return cls(
            host=env.get("ASR_HOST", "127.0.0.1").strip() or "127.0.0.1",
            port=port,
            bearer_token=token,
            backend=env.get("ASR_BACKEND", asr_engine.DEFAULT_BACKEND).strip() or asr_engine.DEFAULT_BACKEND,
            model=env.get("ASR_MODEL", asr_engine.DEFAULT_MODEL).strip() or asr_engine.DEFAULT_MODEL,
        )


@dataclass(frozen=True)
class ConvertedAudio:
    wav_path: pathlib.Path
    pcm_f32le: bytes
    duration_sec: float
    sample_rate: int = TARGET_SAMPLE_RATE


class InvalidAudioError(Exception):
    pass


class AudioTooLongError(InvalidAudioError):
    pass


class AudioConverterUnavailable(Exception):
    pass


class RequestError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _read_exact(path, size):
    data = path.read(size)
    if len(data) != size:
        raise InvalidAudioError("truncated WAV chunk")
    return data


def read_wav_f32le(wav_path: pathlib.Path):
    """Read the canonical ffmpeg WAV output and return (PCM bytes, seconds)."""

    fmt = None
    pcm = None
    try:
        with open(wav_path, "rb") as stream:
            header = stream.read(12)
            if len(header) != 12 or header[:4] != b"RIFF" or header[8:12] != b"WAVE":
                raise InvalidAudioError("output is not RIFF/WAVE")
            while True:
                chunk_header = stream.read(8)
                if not chunk_header:
                    break
                if len(chunk_header) != 8:
                    raise InvalidAudioError("truncated WAV chunk header")
                chunk_id = chunk_header[:4]
                chunk_size = struct.unpack("<I", chunk_header[4:8])[0]
                if chunk_id == b"fmt ":
                    fmt = _read_exact(stream, chunk_size)
                elif chunk_id == b"data":
                    pcm = _read_exact(stream, chunk_size)
                else:
                    stream.seek(chunk_size, os.SEEK_CUR)
                if chunk_size % 2:
                    stream.seek(1, os.SEEK_CUR)
    except OSError as exc:
        raise InvalidAudioError("converted WAV is unreadable") from exc
    if fmt is None or pcm is None:
        raise InvalidAudioError("WAV fmt or data chunk is missing")
    if len(fmt) < 16:
        raise InvalidAudioError("WAV fmt chunk is too short")
    tag, channels, sample_rate, _byte_rate, block_align, bits = struct.unpack("<HHIIHH", fmt[:16])
    if tag == 0xFFFE:
        if len(fmt) < 40 or fmt[24:26] != b"\x03\x00":
            raise InvalidAudioError("unsupported extensible WAV subformat")
    elif tag != 3:
        raise InvalidAudioError("WAV is not float32 PCM")
    if channels != 1 or sample_rate != TARGET_SAMPLE_RATE or block_align != 4 or bits != 32:
        raise InvalidAudioError("WAV is not 16 kHz mono float32 PCM")
    if not pcm or len(pcm) % 4:
        raise InvalidAudioError("float32 PCM payload is empty or misaligned")
    duration = (len(pcm) // 4) / float(TARGET_SAMPLE_RATE)
    return pcm, duration


@contextlib.contextmanager
def converted_audio(upload: bytes, *, ffmpeg_path: str = "ffmpeg", runner=subprocess.run):
    """Convert one upload in a private temporary directory and always clean it."""

    tempdir = pathlib.Path(tempfile.mkdtemp(prefix="voice-asr-"))
    os.chmod(tempdir, 0o700)
    try:
        input_path = tempdir / "input.upload"
        output_path = tempdir / "audio.wav"
        input_path.write_bytes(upload)
        argv = [
            ffmpeg_path,
            "-hide_banner",
            "-nostdin",
            "-loglevel", "error",
            "-y",
            "-i", str(input_path),
            "-vn",
            "-sn",
            "-dn",
            "-map", "a:0",
            "-ar", str(TARGET_SAMPLE_RATE),
            "-ac", "1",
            "-c:a", "pcm_f32le",
            "-t", str(MAX_FFMPEG_OUTPUT_SEC),
            "-f", "wav",
            str(output_path),
        ]
        try:
            completed = runner(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=180,
                check=False,
            )
        except FileNotFoundError as exc:
            raise AudioConverterUnavailable("ffmpeg is not installed") from exc
        except subprocess.TimeoutExpired as exc:
            raise InvalidAudioError("ffmpeg audio conversion timed out") from exc
        except OSError as exc:
            raise AudioConverterUnavailable("ffmpeg could not be started") from exc
        if completed.returncode != 0:
            raise InvalidAudioError("ffmpeg could not decode the audio upload")
        pcm, duration = read_wav_f32le(output_path)
        if duration > MAX_DURATION_SEC:
            raise AudioTooLongError("audio exceeds the maximum duration")
        yield ConvertedAudio(wav_path=output_path, pcm_f32le=pcm, duration_sec=duration)
    finally:
        shutil.rmtree(tempdir, ignore_errors=True)


def parse_multipart(body: bytes, content_type: str):
    if not content_type:
        raise RequestError(400, "invalid_multipart", "multipart content type is required")
    header_message = email.message.Message()
    header_message["Content-Type"] = content_type
    if header_message.get_content_type() != "multipart/form-data":
        raise RequestError(400, "invalid_multipart", "content type must be multipart/form-data")
    boundary = header_message.get_param("boundary")
    if not boundary:
        raise RequestError(400, "invalid_multipart", "multipart boundary is missing")
    synthetic = b"Content-Type: " + content_type.encode("utf-8", errors="replace") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
    message = email.parser.BytesParser(policy=email.policy.default).parsebytes(synthetic)
    if not message.is_multipart():
        raise RequestError(400, "invalid_multipart", "multipart body is malformed")
    fields = {}
    file_payload = None
    for part in message.iter_parts():
        if part.get_content_disposition() != "form-data":
            continue
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True)
        if payload is None:
            payload = b""
        if name == "file":
            if file_payload is not None:
                raise RequestError(400, "invalid_multipart", "only one file field is accepted")
            file_payload = payload
        elif name in {"model", "language", "response_format"}:
            try:
                fields[name] = payload.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise RequestError(400, "invalid_multipart", "form fields must be UTF-8") from exc
    if not file_payload:
        raise RequestError(400, "missing_file", "a non-empty file field is required")
    if len(file_payload) > MAX_UPLOAD_BYTES:
        raise RequestError(413, "upload_too_large", "upload exceeds the 25 MiB limit")
    return fields, file_payload


def current_rss_mib() -> float:
    try:
        with open("/proc/self/statm", "r", encoding="ascii") as statm:
            resident_pages = int(statm.read().split()[1])
        return round(resident_pages * os.sysconf("SC_PAGE_SIZE") / (1024 * 1024), 1)
    except (OSError, ValueError, IndexError):
        return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)


def normalize_language(value):
    if value is None or not value.strip() or value.strip().lower() == "auto":
        return None
    language = value.strip().lower()
    base = language.split("-", 1)[0]
    if base not in {"ru", "en"}:
        raise RequestError(400, "unsupported_language", "only Russian and English language hints are supported")
    return base


def validate_model(value, configured_model):
    if value is None or not value.strip():
        return
    requested = value.strip().lower()
    configured = configured_model.strip().lower()
    aliases = set(MODEL_COMPATIBILITY_ALIASES)
    aliases.add(configured)
    if configured.endswith(".gguf"):
        aliases.add(configured[:-5])
    if requested not in aliases:
        raise RequestError(400, "unsupported_model", "the requested model is not served by this instance")


def error_body(code: str, message: str) -> bytes:
    return json.dumps({"error": {"message": message, "type": "invalid_request_error", "code": code}}, separators=(",", ":")).encode("utf-8")


class VoiceAsrServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, config: ServiceConfig, manager: asr_engine.ManagedEngine, converter=converted_audio):
        self.config = config
        self.manager = manager
        self.converter = converter
        self.job_lock = threading.Lock()
        super().__init__(server_address, VoiceAsrRequestHandler)


class VoiceAsrRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "VoiceASR/1.0"

    def log_message(self, _format, *args):
        return

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/healthz":
            self._handle_health()
        elif path == "/v1/audio/transcriptions":
            self._send_error(RequestError(405, "method_not_allowed", "method is not allowed"))
        else:
            self._send_error(RequestError(404, "not_found", "route not found"))

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != "/v1/audio/transcriptions":
            self._send_error(RequestError(404, "not_found", "route not found"))
            return
        try:
            self._require_auth()
            body = self._read_body()
            fields, upload = parse_multipart(body, self.headers.get("Content-Type", ""))
            validate_model(fields.get("model"), self.server.config.model)
            language = normalize_language(fields.get("language"))
            response_format = (fields.get("response_format") or "json").strip() or "json"
            if response_format not in {"json", "text", "verbose_json"}:
                raise RequestError(400, "unsupported_response_format", "response format is not supported")
            result = self._transcribe_upload(upload, language)
            self._send_transcription(result, response_format)
        except RequestError as exc:
            self._send_error(exc)
        except AudioTooLongError:
            self._send_error(RequestError(400, "audio_too_long", "audio exceeds the maximum duration"))
        except InvalidAudioError:
            self._send_error(RequestError(400, "invalid_audio", "audio upload could not be decoded"))
        except AudioConverterUnavailable:
            self._send_error(RequestError(503, "converter_unavailable", "audio converter is unavailable"))
        except asr_engine.BackendUnavailable as exc:
            self._send_error(RequestError(503, exc.code, "configured ASR backend is unavailable"))
        except asr_engine.EngineError as exc:
            self._send_error(RequestError(500, exc.code, "ASR inference failed"))
        except Exception:
            self._send_error(RequestError(500, "internal_error", "internal service error"))

    def _transcribe_upload(self, upload, language):
        with self.server.job_lock:
            with self.server.converter(upload) as converted:
                if converted.duration_sec <= 0:
                    raise InvalidAudioError("audio duration is zero")
                if converted.duration_sec > MAX_DURATION_SEC:
                    raise AudioTooLongError("audio exceeds the maximum duration")
                if converted.sample_rate != TARGET_SAMPLE_RATE:
                    raise InvalidAudioError("converted audio sample rate is incorrect")
                return self.server.manager.transcribe(converted, language=language)

    def _require_auth(self):
        expected = self.server.config.bearer_token
        if expected is None:
            return
        authorization = self.headers.get("Authorization", "")
        parts = authorization.split(" ")
        supplied = parts[1] if len(parts) == 2 and parts[0].lower() == "bearer" else ""
        if not supplied or not hmac.compare_digest(supplied, expected):
            raise RequestError(401, "invalid_token", "a valid bearer token is required")

    def _read_body(self):
        transfer_encoding = self.headers.get("Transfer-Encoding", "").lower()
        if transfer_encoding:
            if transfer_encoding != "chunked":
                raise RequestError(400, "invalid_request", "unsupported transfer encoding")
            return self._read_chunked_body()
        length_text = self.headers.get("Content-Length")
        if length_text is None:
            raise RequestError(411, "length_required", "content length is required")
        try:
            length = int(length_text)
        except ValueError as exc:
            raise RequestError(400, "invalid_request", "content length is invalid") from exc
        if length < 0:
            raise RequestError(400, "invalid_request", "content length is invalid")
        if length > MAX_REQUEST_BYTES:
            remaining = min(length, MAX_REQUEST_BYTES + 1)
            while remaining:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            self.close_connection = True
            raise RequestError(413, "upload_too_large", "upload exceeds the 25 MiB limit")
        body = self.rfile.read(length)
        if len(body) != length:
            raise RequestError(400, "invalid_request", "request body is truncated")
        return body

    def _read_chunked_body(self):
        chunks = []
        total = 0
        while True:
            line = self.rfile.readline(128)
            if not line:
                raise RequestError(400, "invalid_request", "chunked body is truncated")
            size_text = line.split(b";", 1)[0].strip()
            if not size_text or not all(ch in b"0123456789abcdefABCDEF" for ch in size_text):
                self.close_connection = True
                raise RequestError(400, "invalid_request", "chunk size is invalid")
            size = int(size_text, 16)
            if total + size > MAX_REQUEST_BYTES:
                self.close_connection = True
                raise RequestError(413, "upload_too_large", "upload exceeds the 25 MiB limit")
            if size == 0:
                while True:
                    trailer = self.rfile.readline(1024)
                    if trailer in {b"\r\n", b"\n", b""}:
                        break
                break
            chunk = self.rfile.read(size)
            if len(chunk) != size or self.rfile.read(2) != b"\r\n":
                raise RequestError(400, "invalid_request", "chunked body is malformed")
            chunks.append(chunk)
            total += size
        return b"".join(chunks)

    def _handle_health(self):
        snapshot = self.server.manager.snapshot()
        payload = {
            "ok": True,
            "model": self.server.config.model,
            "backend": self.server.config.backend,
            "loaded": bool(snapshot["loaded"]),
            "idleSec": round(float(snapshot["idleSec"]), 1),
            "rssMiB": current_rss_mib(),
        }
        self._send_bytes(200, json.dumps(payload, separators=(",", ":")).encode("utf-8"), "application/json; charset=utf-8")

    def _send_transcription(self, result, response_format):
        if response_format == "text":
            self._send_bytes(200, result.text.encode("utf-8"), "text/plain; charset=utf-8")
            return
        if response_format == "verbose_json":
            segments = list(result.segments)
            if not segments and result.text:
                segments = [{"id": 0, "start": 0.0, "end": round(float(result.duration_sec), 3), "text": result.text}]
            payload = {
                "task": "transcribe",
                "language": result.language or "und",
                "duration": round(float(result.duration_sec), 3),
                "text": result.text,
                "segments": segments,
            }
        else:
            payload = {"text": result.text}
        self._send_bytes(200, json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), "application/json; charset=utf-8")

    def _send_error(self, error: RequestError):
        headers = {"WWW-Authenticate": "Bearer"} if error.status == 401 else None
        self._send_bytes(error.status, error_body(error.code, error.message), "application/json; charset=utf-8", headers=headers)

    def _send_bytes(self, status, payload, content_type, *, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)


def make_server(config: ServiceConfig, manager: asr_engine.ManagedEngine, *, converter=converted_audio) -> VoiceAsrServer:
    return VoiceAsrServer((config.host, config.port), config, manager, converter=converter)


def build_server(env=None) -> VoiceAsrServer:
    engine_config = asr_engine.EngineConfig.from_env(env)
    service_config = ServiceConfig.from_env(env)
    manager = asr_engine.create_managed_engine(engine_config)
    return make_server(service_config, manager)


def main() -> int:
    service = build_server()
    try:
        service.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        service.server_close()
        service.manager.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
