"""ASR backend adapters and lazy lifecycle management.

The default backend uses the transcribe.cpp C API so the model is loaded only
when the first transcription arrives and can be genuinely unloaded after the
idle timeout. A process-scoped transcribe-cli adapter and the onnx-asr Python
package are available as explicitly configured fallbacks.
"""

from __future__ import annotations

import ctypes
import gc
import math
import os
import pathlib
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Callable, Optional

DEFAULT_BACKEND = "gigaam-v4"
DEFAULT_MODEL = "gigaam-v4-e2e-rnnt"
DEFAULT_MODEL_FILE = "gigaam-v4-e2e-rnnt-Q8_0.gguf"
DEFAULT_IDLE_UNLOAD_SEC = 300.0


class EngineError(Exception):
    """Typed backend failure safe to map at the HTTP boundary."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class BackendUnavailable(EngineError):
    """The configured backend cannot be initialized on this host."""


@dataclass(frozen=True)
class TranscriptionResult:
    text: str
    language: str
    duration_sec: float
    segments: tuple = ()


class TranscribeRunParams(ctypes.Structure):
    _fields_ = [
        ("struct_size", ctypes.c_uint64),
        ("task", ctypes.c_int),
        ("timestamps", ctypes.c_int),
        ("pnc", ctypes.c_int),
        ("itn", ctypes.c_int),
        ("diarize", ctypes.c_int),
        ("language", ctypes.c_char_p),
        ("target_language", ctypes.c_char_p),
        ("keep_special_tags", ctypes.c_bool),
        ("family", ctypes.c_void_p),
        ("spec_k_drafts", ctypes.c_int32),
        ("vocabulary", ctypes.c_void_p),
        ("n_vocabulary", ctypes.c_int32),
        ("prompt", ctypes.c_char_p),
        ("prefix", ctypes.c_char_p),
    ]


class TranscribeSegment(ctypes.Structure):
    _fields_ = [
        ("struct_size", ctypes.c_uint64),
        ("t0_ms", ctypes.c_int64),
        ("t1_ms", ctypes.c_int64),
        ("first_word", ctypes.c_int),
        ("n_words", ctypes.c_int),
        ("first_token", ctypes.c_int),
        ("n_tokens", ctypes.c_int),
        ("text", ctypes.c_char_p),
        ("speaker_id", ctypes.c_int32),
    ]


@dataclass(frozen=True)
class EngineConfig:
    backend: str = DEFAULT_BACKEND
    model: str = DEFAULT_MODEL
    model_path: Optional[pathlib.Path] = None
    transcribe_lib: Optional[pathlib.Path] = None
    transcribe_bin: str = "transcribe-cli"
    gigaam_mode: str = "native"
    idle_unload_sec: float = DEFAULT_IDLE_UNLOAD_SEC

    @classmethod
    def from_env(cls, env=None) -> "EngineConfig":
        env = os.environ if env is None else env
        backend = env.get("ASR_BACKEND", DEFAULT_BACKEND).strip() or DEFAULT_BACKEND
        model = env.get("ASR_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL
        model_dir = pathlib.Path(env.get("ASR_MODEL_DIR", "~/.local/share/darkfactory/models")).expanduser()
        model_path_text = env.get("ASR_MODEL_PATH", "").strip()
        if model_path_text:
            model_path = pathlib.Path(model_path_text).expanduser()
        else:
            if model.endswith(".gguf"):
                filename = model
            elif model == DEFAULT_MODEL:
                filename = DEFAULT_MODEL_FILE
            else:
                filename = f"{model}-Q8_0.gguf"
            model_path = model_dir / filename
        lib_text = env.get("ASR_TRANSCRIBE_LIB", "").strip()
        transcribe_lib = pathlib.Path(lib_text).expanduser() if lib_text else pathlib.Path("~/.local/lib/libtranscribe.so").expanduser()
        try:
            idle_unload_sec = float(env.get("IDLE_UNLOAD_SEC", str(DEFAULT_IDLE_UNLOAD_SEC)))
        except ValueError as exc:
            raise ValueError("IDLE_UNLOAD_SEC must be a number") from exc
        if not math.isfinite(idle_unload_sec) or idle_unload_sec < 0:
            raise ValueError("IDLE_UNLOAD_SEC must be a finite non-negative number")
        return cls(
            backend=backend,
            model=model,
            model_path=model_path,
            transcribe_lib=transcribe_lib,
            transcribe_bin=env.get("ASR_TRANSCRIBE_BIN", "transcribe-cli").strip() or "transcribe-cli",
            gigaam_mode=env.get("ASR_GIGAAM_MODE", "native").strip().lower() or "native",
            idle_unload_sec=idle_unload_sec,
        )


class ManagedEngine:
    """Owns lazy model state and serializes the one-at-a-time inference path."""

    def __init__(self, backend_factory: Callable[[], object], idle_unload_sec: float = DEFAULT_IDLE_UNLOAD_SEC, *, timer_factory=None, monotonic=None):
        self._backend_factory = backend_factory
        self._idle_unload_sec = float(idle_unload_sec)
        self._timer_factory = timer_factory or threading.Timer
        self._monotonic = monotonic or time.monotonic
        self._inference_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._backend = None
        self._loaded = False
        self._last_activity = None
        self._timer = None
        self._timer_generation = 0
        self._unload_error = None

    def transcribe(self, audio, language=None) -> TranscriptionResult:
        with self._inference_lock:
            backend = self._ensure_loaded_locked()
            try:
                return backend.transcribe(audio, language=language)
            finally:
                self._touch()

    def snapshot(self) -> dict:
        with self._state_lock:
            last_activity = self._last_activity
            loaded = self._loaded
            unload_error = self._unload_error
            backend = self._backend
        idle = 0.0 if last_activity is None else max(0.0, self._monotonic() - last_activity)
        persistent = getattr(backend, "persistent_model", True)
        return {"loaded": bool(loaded and persistent), "idleSec": idle, "unloadError": unload_error}

    def shutdown(self):
        with self._inference_lock:
            with self._state_lock:
                timer = self._timer
                self._timer = None
                self._timer_generation += 1
                backend = self._backend
                self._backend = None
                self._loaded = False
            if timer is not None:
                timer.cancel()
            if backend is not None:
                backend.unload()

    def _ensure_loaded_locked(self):
        with self._state_lock:
            backend = self._backend
            loaded = self._loaded
        if backend is not None and loaded:
            return backend
        backend = self._backend_factory()
        try:
            backend.load()
        except Exception:
            with self._state_lock:
                self._backend = None
                self._loaded = False
            raise
        with self._state_lock:
            self._backend = backend
            self._loaded = True
        return backend

    def _touch(self):
        now = self._monotonic()
        with self._state_lock:
            self._last_activity = now
            old_timer = self._timer
            self._timer = None
        if old_timer is not None:
            old_timer.cancel()
        if self._idle_unload_sec <= 0:
            return
        with self._state_lock:
            self._timer_generation += 1
            generation = self._timer_generation
        timer = self._new_timer(self._idle_unload_sec, generation)
        with self._state_lock:
            self._timer = timer
        timer.start()

    def _new_timer(self, delay, generation):
        timer = self._timer_factory(delay, lambda: self._idle_unload(generation))
        timer.daemon = True
        return timer

    def _idle_unload(self, generation):
        with self._inference_lock:
            with self._state_lock:
                if generation != self._timer_generation:
                    return
                backend = self._backend
                last_activity = self._last_activity
            if backend is None or last_activity is None:
                return
            elapsed = self._monotonic() - last_activity
            remaining = self._idle_unload_sec - elapsed
            if remaining > 0:
                timer = self._new_timer(remaining, generation)
                with self._state_lock:
                    if generation != self._timer_generation:
                        timer.cancel()
                        return
                    self._timer = timer
                timer.start()
                return
            with self._state_lock:
                if self._backend is not backend:
                    return
                self._backend = None
                self._loaded = False
                self._timer = None
            try:
                backend.unload()
            except Exception as exc:
                with self._state_lock:
                    self._unload_error = type(exc).__name__


class GigaamNativeEngine:
    """Persistent transcribe.cpp session backed by the shared GGML library."""

    def __init__(self, *, model_path: pathlib.Path, library_path: pathlib.Path, ctypes_module=ctypes, library_loader=None):
        self.model_path = pathlib.Path(model_path)
        self.library_path = pathlib.Path(library_path)
        self._library_loader = library_loader
        self._ctypes = ctypes_module
        self._lib = None
        self._session = None

    def load(self):
        if self._session is not None:
            return
        if not self.model_path.is_file():
            raise BackendUnavailable("model_unavailable", "configured GigaAM GGUF model is not present")
        if not self.library_path.is_file():
            raise BackendUnavailable("backend_unavailable", "configured transcribe.cpp shared library is not present")
        c = self._ctypes
        try:
            lib = (self._library_loader or c.CDLL)(str(self.library_path))
        except OSError as exc:
            raise BackendUnavailable("backend_unavailable", "transcribe.cpp shared library could not be loaded") from exc
        required = [
            "transcribe_init_backends_default",
            "transcribe_open",
            "transcribe_session_free",
            "transcribe_run",
            "transcribe_run_params_init",
            "transcribe_full_text",
            "transcribe_detected_language",
            "transcribe_n_segments",
            "transcribe_segment_init",
            "transcribe_get_segment",
        ]
        if any(not hasattr(lib, name) for name in required):
            raise BackendUnavailable("backend_unavailable", "transcribe.cpp library does not expose the required C API")
        lib.transcribe_init_backends_default.argtypes = []
        lib.transcribe_init_backends_default.restype = c.c_int
        init_status = lib.transcribe_init_backends_default()
        if init_status != 0:
            raise BackendUnavailable("backend_unavailable", f"transcribe.cpp backend initialization failed with status {init_status}")
        lib.transcribe_open.argtypes = [c.c_char_p, c.c_void_p, c.c_void_p, c.POINTER(c.c_void_p)]
        lib.transcribe_open.restype = c.c_int
        lib.transcribe_session_free.argtypes = [c.c_void_p]
        lib.transcribe_session_free.restype = None
        lib.transcribe_run.argtypes = [c.c_void_p, c.POINTER(c.c_float), c.c_int, c.POINTER(TranscribeRunParams)]
        lib.transcribe_run.restype = c.c_int
        lib.transcribe_run_params_init.argtypes = [c.POINTER(TranscribeRunParams)]
        lib.transcribe_run_params_init.restype = None
        lib.transcribe_full_text.argtypes = [c.c_void_p]
        lib.transcribe_full_text.restype = c.c_char_p
        lib.transcribe_detected_language.argtypes = [c.c_void_p]
        lib.transcribe_detected_language.restype = c.c_char_p
        lib.transcribe_n_segments.argtypes = [c.c_void_p]
        lib.transcribe_n_segments.restype = c.c_int
        lib.transcribe_segment_init.argtypes = [c.POINTER(TranscribeSegment)]
        lib.transcribe_segment_init.restype = None
        lib.transcribe_get_segment.argtypes = [c.c_void_p, c.c_int, c.POINTER(TranscribeSegment)]
        lib.transcribe_get_segment.restype = c.c_int
        session = c.c_void_p()
        status = lib.transcribe_open(os.fsencode(self.model_path), None, None, c.byref(session))
        if status != 0 or not session:
            raise BackendUnavailable("backend_unavailable", f"transcribe.cpp model initialization failed with status {status}")
        self._lib = lib
        self._session = session

    def transcribe(self, audio, language=None) -> TranscriptionResult:
        if self._session is None or self._lib is None:
            raise BackendUnavailable("backend_unavailable", "GigaAM backend is not loaded")
        pcm = audio.pcm_f32le
        if not pcm or len(pcm) % 4:
            raise EngineError("invalid_audio", "internal PCM payload is malformed")
        c = self._ctypes
        pcm_buffer = c.create_string_buffer(pcm, len(pcm))
        pcm_pointer = c.cast(pcm_buffer, c.POINTER(c.c_float))
        params = TranscribeRunParams()
        self._lib.transcribe_run_params_init(c.byref(params))
        if language:
            params.language = language.encode("ascii", errors="ignore")
        status = self._lib.transcribe_run(self._session, pcm_pointer, len(pcm) // 4, c.byref(params))
        if status != 0:
            raise EngineError("inference_failed", f"transcribe.cpp inference failed with status {status}")
        text_bytes = self._lib.transcribe_full_text(self._session) or b""
        detected_bytes = self._lib.transcribe_detected_language(self._session) or b""
        text = text_bytes.decode("utf-8", errors="replace").strip()
        detected = detected_bytes.decode("ascii", errors="ignore").strip().lower()
        hint = (language or "").split("-", 1)[0].lower()
        segments = []
        for index in range(max(0, self._lib.transcribe_n_segments(self._session))):
            row = TranscribeSegment()
            self._lib.transcribe_segment_init(c.byref(row))
            if self._lib.transcribe_get_segment(self._session, index, c.byref(row)) != 0:
                continue
            row_text = (row.text or b"").decode("utf-8", errors="replace").strip()
            if row_text:
                segments.append({
                    "id": index,
                    "start": round(row.t0_ms / 1000.0, 3),
                    "end": round(row.t1_ms / 1000.0, 3),
                    "text": row_text,
                })
        return TranscriptionResult(text=text, language=detected or hint or "und", duration_sec=audio.duration_sec, segments=tuple(segments))

    def unload(self):
        session = self._session
        self._session = None
        if session is not None and self._lib is not None:
            self._lib.transcribe_session_free(session)
        self._lib = None
        gc.collect()


class GigaamCliEngine:
    """Explicit process-scoped fallback for a transcribe-cli installation.

    The CLI reloads weights inside each child process. This adapter is kept for
    hosts that cannot build the shared library; the native adapter is the only
    one with a persistent warm model session.
    """

    persistent_model = False

    def __init__(self, *, model_path: pathlib.Path, binary: str = "transcribe-cli", runner=subprocess.run, which=shutil.which):
        self.model_path = pathlib.Path(model_path)
        self.binary = binary
        self._runner = runner
        self._which = which
        self._ready = False

    def load(self):
        if not self.model_path.is_file():
            raise BackendUnavailable("model_unavailable", "configured GigaAM GGUF model is not present")
        if os.sep in self.binary or (os.altsep and os.altsep in self.binary):
            if not os.access(self.binary, os.X_OK):
                raise BackendUnavailable("backend_unavailable", "configured transcribe-cli binary is not executable")
        elif self._which(self.binary) is None:
            raise BackendUnavailable("backend_unavailable", "transcribe-cli is not available on PATH")
        self._ready = True

    def transcribe(self, audio, language=None) -> TranscriptionResult:
        if not self._ready:
            raise BackendUnavailable("backend_unavailable", "transcribe-cli backend is not initialized")
        argv = [self.binary, "-m", str(self.model_path), str(audio.wav_path)]
        timeout = max(120.0, audio.duration_sec * 2.0 + 30.0)
        try:
            completed = self._runner(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise EngineError("inference_timeout", "transcribe-cli inference timed out") from exc
        except OSError as exc:
            raise BackendUnavailable("backend_unavailable", "transcribe-cli could not be started") from exc
        if completed.returncode != 0:
            raise EngineError("inference_failed", "transcribe-cli inference failed")
        stdout = completed.stdout.decode("utf-8", errors="replace") if isinstance(completed.stdout, bytes) else str(completed.stdout or "")
        hint = (language or "").split("-", 1)[0].lower()
        return TranscriptionResult(text=stdout.strip(), language=hint or "und", duration_sec=audio.duration_sec)

    def unload(self):
        self._ready = False


class OnnxAsrEngine:
    """onnx-asr fallback with Silero VAD for long-form audio."""

    def __init__(self, *, model: str, module_loader=None, numpy_loader=None):
        self.model = model
        self._module_loader = module_loader or self._import_module
        self._numpy_loader = numpy_loader or self._import_numpy
        self._module = None
        self._numpy = None
        self._model = None
        self._long_model = None

    @staticmethod
    def _import_module():
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        try:
            import onnx_asr
        except ImportError as exc:
            raise BackendUnavailable("backend_unavailable", "onnx-asr is not installed") from exc
        return onnx_asr

    @staticmethod
    def _import_numpy():
        try:
            import numpy
        except ImportError as exc:
            raise BackendUnavailable("backend_unavailable", "numpy is not installed") from exc
        return numpy

    def load(self):
        if self._model is not None:
            return
        self._module = self._module_loader()
        self._numpy = self._numpy_loader()
        try:
            self._model = self._module.load_model(self.model)
        except Exception as exc:
            raise BackendUnavailable("model_unavailable", "configured onnx-asr model could not be loaded") from exc

    def transcribe(self, audio, language=None) -> TranscriptionResult:
        if self._model is None:
            raise BackendUnavailable("backend_unavailable", "onnx-asr backend is not loaded")
        use_vad = audio.duration_sec > 25.0
        model = self._model
        if use_vad:
            if self._long_model is None:
                try:
                    vad = self._module.load_vad("silero")
                    self._long_model = self._model.with_vad(vad)
                except Exception as exc:
                    raise BackendUnavailable("backend_unavailable", "onnx-asr VAD could not be loaded") from exc
            model = self._long_model
        try:
            waveform = self._numpy.frombuffer(audio.pcm_f32le, dtype="<f4")
            result = model.recognize(waveform, sample_rate=16000)
        except Exception as exc:
            raise EngineError("inference_failed", "onnx-asr inference failed") from exc
        segments = []
        if use_vad:
            parts = []
            for index, segment in enumerate(result):
                segment_text = getattr(segment, "text", str(segment)).strip()
                if segment_text:
                    parts.append(segment_text)
                    start = getattr(segment, "start", None)
                    end = getattr(segment, "end", None)
                    segments.append({
                        "id": index,
                        "start": round(float(start), 3) if isinstance(start, (int, float)) else 0.0,
                        "end": round(float(end), 3) if isinstance(end, (int, float)) else round(audio.duration_sec, 3),
                        "text": segment_text,
                    })
            text = " ".join(parts)
        else:
            text = getattr(result, "text", result)
            text = str(text).strip()
        hint = (language or "").split("-", 1)[0].lower()
        return TranscriptionResult(text=text, language=hint or "und", duration_sec=audio.duration_sec, segments=tuple(segments))

    def unload(self):
        self._long_model = None
        self._model = None
        self._module = None
        self._numpy = None
        gc.collect()


def create_backend(config: EngineConfig):
    model_path = config.model_path
    if model_path is None:
        filename = config.model if config.model.endswith(".gguf") else f"{config.model}-Q8_0.gguf"
        model_path = pathlib.Path("~/.local/share/darkfactory/models").expanduser() / filename
    library_path = config.transcribe_lib or pathlib.Path("~/.local/lib/libtranscribe.so").expanduser()
    if config.backend == "gigaam-v4":
        if config.gigaam_mode == "native":
            return GigaamNativeEngine(model_path=model_path, library_path=library_path)
        if config.gigaam_mode == "cli":
            return GigaamCliEngine(model_path=model_path, binary=config.transcribe_bin)
        raise ValueError(f"unsupported GigaAM mode: {config.gigaam_mode}")
    if config.backend == "onnx-asr":
        return OnnxAsrEngine(model=config.model)
    raise ValueError(f"unsupported ASR backend: {config.backend}")


def create_managed_engine(config: EngineConfig) -> ManagedEngine:
    return ManagedEngine(lambda: create_backend(config), idle_unload_sec=config.idle_unload_sec)
