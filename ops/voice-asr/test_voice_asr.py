"""Offline contract tests for the local voice ASR service."""

import contextlib
import ctypes
import hmac
import http.client
import json
import os
import pathlib
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import asr_engine
import server as server_module


def multipart_body(fields=None, file_bytes=b"ogg-bytes", filename="audio.ogg", boundary="voice-test-boundary"):
    fields = fields or {}
    chunks = []
    for name, value in fields.items():
        chunks.extend([
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode(),
            str(value).encode(),
            b"\r\n",
        ])
    if file_bytes is not None:
        chunks.extend([
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode(),
            b"Content-Type: audio/ogg\r\n\r\n",
            file_bytes,
            b"\r\n",
        ])
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def wav_f32le_bytes(sample_count=160, sample_rate=16000):
    pcm = b"\x00\x00\x00\x00" * sample_count
    fmt = struct.pack("<HHIIHH", 3, 1, sample_rate, sample_rate * 4, 4, 32)
    payload = b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(pcm)) + pcm
    return b"RIFF" + struct.pack("<I", 4 + len(payload)) + b"WAVE" + payload


class FakeBackend:
    def __init__(self, text="hello world", delay=0):
        self.text = text
        self.delay = delay
        self.load_count = 0
        self.unload_count = 0
        self.calls = []
        self.active = 0
        self.max_active = 0
        self.lock = threading.Lock()

    def load(self):
        self.load_count += 1

    def unload(self):
        self.unload_count += 1

    def transcribe(self, audio, language=None):
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            if self.delay:
                time.sleep(self.delay)
            self.calls.append({"duration": audio.duration_sec, "language": language, "pcm": audio.pcm_f32le})
            return asr_engine.TranscriptionResult(self.text, language or "en", audio.duration_sec)
        finally:
            with self.lock:
                self.active -= 1


@contextlib.contextmanager
def fake_converter(duration=1.0, pcm=b"\x00\x00\x00\x00"):
    yield server_module.ConvertedAudio(
        wav_path=pathlib.Path("audio.wav"),
        pcm_f32le=pcm,
        duration_sec=duration,
        sample_rate=16000,
    )


def converter_for(duration):
    @contextlib.contextmanager
    def convert(_payload):
        with fake_converter(duration=duration) as converted:
            yield converted
    return convert


class ManualClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class ManualTimer:
    instances = []

    def __init__(self, delay, callback):
        self.delay = delay
        self.callback = callback
        self.cancelled = False
        self.started = False
        self.daemon = False
        ManualTimer.instances.append(self)

    def start(self):
        self.started = True

    def cancel(self):
        self.cancelled = True

    def fire(self):
        if self.started and not self.cancelled:
            self.callback()


class ManagedEngineTest(unittest.TestCase):
    def setUp(self):
        ManualTimer.instances = []

    def test_lazy_load_reuse_and_idle_unload(self):
        clock = ManualClock()
        backend = FakeBackend()
        factory_calls = []

        def factory():
            factory_calls.append(1)
            return backend

        manager = asr_engine.ManagedEngine(factory, idle_unload_sec=30, timer_factory=ManualTimer, monotonic=clock)
        self.assertEqual(factory_calls, [])
        with fake_converter() as audio:
            first = manager.transcribe(audio, language="en")
            self.assertEqual(first.text, "hello world")
            self.assertEqual(factory_calls, [1])
            self.assertEqual(backend.load_count, 1)
            self.assertTrue(manager.snapshot()["loaded"])
            manager.transcribe(audio, language="ru")
            self.assertEqual(factory_calls, [1])
            self.assertEqual(backend.load_count, 1)
            self.assertEqual(len(ManualTimer.instances), 2)
            self.assertTrue(ManualTimer.instances[0].cancelled)
            clock.advance(31)
            ManualTimer.instances[-1].fire()
            self.assertEqual(backend.unload_count, 1)
            self.assertFalse(manager.snapshot()["loaded"])
            manager.transcribe(audio, language="en")
            self.assertEqual(factory_calls, [1, 1])
            self.assertEqual(backend.load_count, 2)
        manager.shutdown()
        self.assertGreaterEqual(backend.unload_count, 2)

    def test_early_timer_does_not_unload_before_idle_deadline(self):
        clock = ManualClock()
        backend = FakeBackend()
        manager = asr_engine.ManagedEngine(lambda: backend, idle_unload_sec=30, timer_factory=ManualTimer, monotonic=clock)
        with fake_converter() as audio:
            manager.transcribe(audio)
        first_timer = ManualTimer.instances[-1]
        clock.advance(10)
        first_timer.fire()
        self.assertTrue(manager.snapshot()["loaded"])
        self.assertEqual(backend.unload_count, 0)
        self.assertIsNot(ManualTimer.instances[-1], first_timer)
        clock.advance(21)
        ManualTimer.instances[-1].fire()
        self.assertFalse(manager.snapshot()["loaded"])
        self.assertEqual(backend.unload_count, 1)
        manager.shutdown()

    def test_inferences_are_serialized(self):
        backend = FakeBackend(delay=0.03)
        manager = asr_engine.ManagedEngine(lambda: backend, idle_unload_sec=0)
        errors = []

        def work():
            try:
                with fake_converter() as audio:
                    manager.transcribe(audio)
            except Exception as exc:  # pragma: no cover - asserted below
                errors.append(exc)

        threads = [threading.Thread(target=work) for _ in range(3)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(backend.calls), 3)
        self.assertEqual(backend.max_active, 1)
        manager.shutdown()


class ServiceTestCase(unittest.TestCase):
    def start_service(self, *, token=None, converter=None, backend=None):
        backend = backend or FakeBackend()
        manager = asr_engine.ManagedEngine(lambda: backend, idle_unload_sec=0)
        config = server_module.ServiceConfig(host="127.0.0.1", port=0, bearer_token=token)
        service = server_module.make_server(config, manager, converter=converter or converter_for(1.0))
        thread = threading.Thread(target=service.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(self._stop_service, service, manager, thread)
        return service, backend

    @staticmethod
    def _stop_service(service, manager, thread):
        service.shutdown()
        service.server_close()
        manager.shutdown()
        thread.join(timeout=2)

    def request(self, service, method, path, body=None, headers=None):
        host, port = service.server_address[:2]
        conn = http.client.HTTPConnection(host, port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            payload = response.read()
            return response.status, dict(response.getheaders()), payload
        finally:
            conn.close()

    @staticmethod
    def read_raw_response(reader):
        status_line = reader.readline()
        parts = status_line.split(None, 2)
        status = int(parts[1]) if len(parts) >= 2 else 0
        headers = {}
        while True:
            line = reader.readline()
            if line in {b"\r\n", b"\n", b""}:
                break
            name, value = line.decode("latin-1").split(":", 1)
            headers[name.lower()] = value.strip()
        length = int(headers.get("content-length", "0"))
        return status, headers, reader.read(length)

    def raw_connection(self, service, request_head):
        host, port = service.server_address[:2]
        sock = socket.create_connection((host, port), timeout=2)
        sock.settimeout(2)
        sock.sendall(request_head)
        return sock, sock.makefile("rb")

    def post_audio(self, service, fields=None, file_bytes=b"ogg", token="secret"):
        body, content_type = multipart_body(fields=fields or {"model": "gigaam", "response_format": "json"}, file_bytes=file_bytes)
        headers = {"Content-Type": content_type}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        return self.request(service, "POST", "/v1/audio/transcriptions", body, headers)

    def test_health_contract_before_model_load(self):
        service, backend = self.start_service()
        status, headers, payload = self.request(service, "GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(backend.load_count, 0)
        data = json.loads(payload)
        self.assertEqual(data["ok"], True)
        self.assertEqual(data["backend"], "gigaam-v4")
        self.assertEqual(data["model"], "gigaam-v4-e2e-rnnt")
        self.assertEqual(data["loaded"], False)
        self.assertIsInstance(data["idleSec"], (int, float))
        self.assertIsInstance(data["rssMiB"], (int, float))
        self.assertGreaterEqual(data["rssMiB"], 0)
        self.assertIn("application/json", headers.get("Content-Type", ""))

    def test_json_transcription_accepts_multipart_and_default_model_alias(self):
        service, backend = self.start_service()
        status, headers, payload = self.post_audio(service, token=None)
        self.assertEqual(status, 200, payload)
        self.assertEqual(json.loads(payload), {"text": "hello world"})
        self.assertEqual(backend.load_count, 1)
        self.assertEqual(len(backend.calls), 1)
        self.assertIn("application/json", headers.get("Content-Type", ""))

    def test_text_and_verbose_json_response_formats(self):
        service, backend = self.start_service(converter=converter_for(2.5))
        for fmt in ("text", "verbose_json"):
            status, headers, payload = self.post_audio(service, {"model": "gigaam-v4-e2e-rnnt", "language": "en", "response_format": fmt}, token=None)
            self.assertEqual(status, 200, payload)
            if fmt == "text":
                self.assertEqual(payload.decode(), "hello world")
                self.assertIn("text/plain", headers.get("Content-Type", ""))
            else:
                data = json.loads(payload)
                self.assertEqual(data["text"], "hello world")
                self.assertEqual(data["duration"], 2.5)
                self.assertEqual(data["language"], "en")
                self.assertIn("segments", data)

    def test_duration_boundary_exact_and_over_limit(self):
        service, backend = self.start_service(converter=converter_for(600.0))
        status, _headers, payload = self.post_audio(service, token=None)
        self.assertEqual(status, 200, payload)
        service2, backend2 = self.start_service(converter=converter_for(600.1))
        status, _headers, payload = self.post_audio(service2, token=None)
        self.assertEqual(status, 400)
        self.assertIn(b"audio_too_long", payload)
        self.assertEqual(backend2.calls, [])

    def test_zero_duration_is_rejected(self):
        service, backend = self.start_service(converter=converter_for(0.0))
        status, _headers, payload = self.post_audio(service, token=None)
        self.assertEqual(status, 400)
        self.assertIn(b"invalid_audio", payload)
        self.assertEqual(backend.calls, [])

    def test_upload_over_25_mib_returns_413_without_inference(self):
        service, backend = self.start_service()
        body, content_type = multipart_body(
            fields={"model": "gigaam", "response_format": "json"},
            file_bytes=b"x" * (server_module.MAX_UPLOAD_BYTES + 1),
        )
        status, _headers, payload = self.request(
            service,
            "POST",
            "/v1/audio/transcriptions",
            body,
            {"Content-Type": content_type},
        )
        self.assertEqual(status, 413)
        self.assertIn(b"upload_too_large", payload)
        self.assertEqual(backend.calls, [])

    def test_upload_exactly_25_mib_including_multipart_overhead_is_accepted(self):
        service, backend = self.start_service()
        body, content_type = multipart_body(
            fields={"model": "gigaam", "response_format": "json"},
            file_bytes=b"x" * server_module.MAX_UPLOAD_BYTES,
        )
        status, _headers, payload = self.request(
            service,
            "POST",
            "/v1/audio/transcriptions",
            body,
            {"Content-Type": content_type},
        )
        self.assertEqual(status, 200, payload[:200])
        self.assertEqual(len(backend.calls), 1)

    def test_negative_chunk_size_is_rejected_before_reading_body(self):
        service, backend = self.start_service()
        head = (
            b"POST /v1/audio/transcriptions HTTP/1.1\r\n"
            b"Host: 127.0.0.1\r\n"
            b"Transfer-Encoding: chunked\r\n"
            b"Content-Type: multipart/form-data; boundary=x\r\n"
            b"\r\n"
            b"-1\r\n"
        )
        sock, reader = self.raw_connection(service, head)
        with sock:
            status, _headers, payload = self.read_raw_response(reader)
            reader.close()
        self.assertEqual(status, 400)
        self.assertIn(b"invalid_request", payload)
        self.assertEqual(backend.calls, [])

    def test_oversize_chunk_returns_413_and_closes_desynchronized_connection(self):
        service, backend = self.start_service()
        oversized = format(server_module.MAX_REQUEST_BYTES + 1, "x").encode("ascii")
        head = (
            b"POST /v1/audio/transcriptions HTTP/1.1\r\n"
            b"Host: 127.0.0.1\r\n"
            b"Transfer-Encoding: chunked\r\n"
            b"Content-Type: multipart/form-data; boundary=x\r\n"
            b"\r\n"
            + oversized + b"\r\n"
        )
        sock, reader = self.raw_connection(service, head)
        with sock:
            status, _headers, payload = self.read_raw_response(reader)
            self.assertEqual(reader.read(1), b"")
            reader.close()
        self.assertEqual(status, 413)
        self.assertIn(b"upload_too_large", payload)
        self.assertEqual(backend.calls, [])

    def test_bearer_token_required_and_checked_with_compare_digest(self):
        service, backend = self.start_service(token="secret")
        missing, _h, missing_payload = self.post_audio(service, token=None)
        self.assertEqual(missing, 401)
        bad, _h, bad_payload = self.post_audio(service, token="wrong")
        self.assertEqual(bad, 401)
        self.assertEqual(backend.calls, [])
        real_compare = hmac.compare_digest
        with mock.patch.object(server_module.hmac, "compare_digest", side_effect=real_compare) as compare:
            good, _h, good_payload = self.post_audio(service, token="secret")
        self.assertEqual(good, 200, good_payload)
        self.assertTrue(compare.called)
        self.assertEqual(len(backend.calls), 1)
        self.assertIn(b"invalid_token", missing_payload + bad_payload)

    def test_health_does_not_require_bearer_token(self):
        service, _backend = self.start_service(token="secret")
        status, _headers, payload = self.request(service, "GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(payload)["ok"], True)

    def test_invalid_multipart_missing_file_and_empty_file_are_400(self):
        service, backend = self.start_service()
        status, _h, payload = self.post_audio(service, file_bytes=None, token=None)
        self.assertEqual(status, 400)
        self.assertIn(b"missing_file", payload)
        status, _h, payload = self.post_audio(service, file_bytes=b"", token=None)
        self.assertEqual(status, 400)
        self.assertIn(b"missing_file", payload)
        status, _h, payload = self.request(service, "POST", "/v1/audio/transcriptions", b"not multipart", {"Content-Type": "multipart/form-data"})
        self.assertEqual(status, 400)
        self.assertEqual(backend.calls, [])

    def test_regional_language_hint_is_canonicalized_for_native_backend(self):
        service, backend = self.start_service()
        status, _headers, payload = self.post_audio(service, {"model": "gigaam", "language": "en-US", "response_format": "json"}, token=None)
        self.assertEqual(status, 200, payload)
        self.assertEqual(backend.calls[0]["language"], "en")

    def test_whisper_compatibility_alias_is_accepted(self):
        service, backend = self.start_service()
        status, _headers, payload = self.post_audio(service, {"model": "whisper-1", "response_format": "json"}, token=None)
        self.assertEqual(status, 200, payload)
        self.assertEqual(json.loads(payload), {"text": "hello world"})
        self.assertEqual(len(backend.calls), 1)

    def test_unsupported_model_language_response_format_and_routes_fail_closed(self):
        service, backend = self.start_service()
        cases = [
            ({"model": "not-the-configured-model", "response_format": "json"}, b"unsupported_model"),
            ({"model": "gigaam", "language": "de", "response_format": "json"}, b"unsupported_language"),
            ({"model": "gigaam", "response_format": "srt"}, b"unsupported_response_format"),
        ]
        for fields, code in cases:
            status, _h, payload = self.post_audio(service, fields, token=None)
            self.assertEqual(status, 400)
            self.assertIn(code, payload)
        self.assertEqual(backend.calls, [])
        status, _h, _payload = self.request(service, "GET", "/unknown")
        self.assertEqual(status, 404)
        status, _h, _payload = self.request(service, "GET", "/v1/audio/transcriptions")
        self.assertEqual(status, 405)


class ConversionTest(unittest.TestCase):
    def test_ffmpeg_conversion_uses_argv_nostdin_private_tempdir_and_cleans_up(self):
        calls = []
        modes = []

        def runner(argv, **kwargs):
            calls.append((list(argv), dict(kwargs)))
            output = pathlib.Path(argv[-1])
            modes.append(stat.S_IMODE(os.stat(output.parent).st_mode))
            output.write_bytes(wav_f32le_bytes(sample_count=160))
            return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        with server_module.converted_audio(b"input", runner=runner) as converted:
            self.assertEqual(converted.duration_sec, 0.01)
            self.assertEqual(converted.sample_rate, 16000)
            self.assertEqual(len(converted.pcm_f32le), 160 * 4)
            tempdir = converted.wav_path.parent
            self.assertTrue(tempdir.exists())
        self.assertFalse(tempdir.exists())
        self.assertEqual(modes, [0o700])
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertIsInstance(argv, list)
        self.assertIn("-nostdin", argv)
        self.assertNotIn("shell=True", repr(kwargs))
        self.assertFalse(kwargs.get("shell", False))
        self.assertIs(kwargs.get("stdin"), subprocess.DEVNULL)
        self.assertEqual(argv[0], "ffmpeg")

    def test_ffmpeg_failure_and_malformed_wav_are_invalid_audio(self):
        def failing(argv, **kwargs):
            return subprocess.CompletedProcess(argv, 1, stdout=b"", stderr=b"decode failed")

        with self.assertRaisesRegex(server_module.InvalidAudioError, "ffmpeg"):
            with server_module.converted_audio(b"input", runner=failing):
                pass

        def empty_output(argv, **kwargs):
            pathlib.Path(argv[-1]).write_bytes(b"not wave")
            return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        with self.assertRaises(server_module.InvalidAudioError):
            with server_module.converted_audio(b"input", runner=empty_output):
                pass


class BackendTest(unittest.TestCase):
    def test_cli_backend_uses_argv_without_shell(self):
        with tempfile.TemporaryDirectory() as directory:
            model = pathlib.Path(directory) / "model.gguf"
            model.write_bytes(b"model")
            calls = []

            def runner(argv, **kwargs):
                calls.append((list(argv), dict(kwargs)))
                return subprocess.CompletedProcess(argv, 0, stdout=b" transcript\n", stderr=b"")

            binary = pathlib.Path(directory) / "transcribe-cli"
            binary.write_text("#!/bin/sh\n")
            binary.chmod(0o700)
            engine = asr_engine.GigaamCliEngine(model_path=model, binary=str(binary), runner=runner)
            engine.load()
            with fake_converter() as audio:
                result = engine.transcribe(audio, language="ru")
            self.assertEqual(result.text, "transcript")
            argv, kwargs = calls[0]
            self.assertEqual(argv[:3], [str(binary), "-m", str(model)])
            self.assertTrue(argv[-1].endswith("audio.wav"))
            self.assertFalse(kwargs.get("shell", False))
            self.assertIs(kwargs.get("stdin"), subprocess.DEVNULL)
            engine.unload()


    def test_native_backend_uses_persistent_ctypes_session_and_frees_it(self):
        class NativeFunction:
            def __init__(self, callback, result=None):
                self.callback = callback
                self.result = result
                self.argtypes = None
                self.restype = None

            def __call__(self, *args):
                value = self.callback(*args)
                return value if self.result is None else self.result

        class FakeNativeLibrary:
            def __init__(self):
                self.init_calls = 0
                self.open_calls = []
                self.run_calls = []
                self.free_calls = []
                self.transcribe_init_backends_default = NativeFunction(self.init_backends, result=0)
                self.transcribe_open = NativeFunction(self.open, result=0)
                self.transcribe_run = NativeFunction(self.run, result=0)
                self.transcribe_run_params_init = NativeFunction(self.run_params_init)
                self.transcribe_full_text = NativeFunction(lambda session: b"native transcript")
                self.transcribe_detected_language = NativeFunction(lambda session: b"ru")
                self.transcribe_n_segments = NativeFunction(lambda session: 1)
                self.transcribe_segment_init = NativeFunction(self.segment_init)
                self.transcribe_get_segment = NativeFunction(self.get_segment, result=0)
                self.transcribe_session_free = NativeFunction(self.free)

            def init_backends(self):
                self.init_calls += 1

            def open(self, path, load_params, session_params, out_session):
                self.open_calls.append((path, load_params, session_params))
                ctypes.memmove(out_session, ctypes.byref(ctypes.c_void_p(77)), ctypes.sizeof(ctypes.c_void_p))

            def run_params_init(self, out_params):
                params = ctypes.cast(out_params, ctypes.POINTER(asr_engine.TranscribeRunParams)).contents
                params.struct_size = ctypes.sizeof(asr_engine.TranscribeRunParams)

            def run(self, session, pcm, sample_count, params):
                run_params = ctypes.cast(params, ctypes.POINTER(asr_engine.TranscribeRunParams)).contents
                self.run_calls.append((session.value if hasattr(session, "value") else session, ctypes.string_at(pcm, 4), sample_count, run_params.language))

            def segment_init(self, out_row):
                row = ctypes.cast(out_row, ctypes.POINTER(asr_engine.TranscribeSegment)).contents
                row.struct_size = ctypes.sizeof(asr_engine.TranscribeSegment)

            def get_segment(self, session, index, out_row):
                row = ctypes.cast(out_row, ctypes.POINTER(asr_engine.TranscribeSegment)).contents
                row.t0_ms = 100
                row.t1_ms = 900
                row.text = b"native transcript"

            def free(self, session):
                self.free_calls.append(session.value if hasattr(session, "value") else session)

        with tempfile.TemporaryDirectory() as directory:
            model = pathlib.Path(directory) / "model.gguf"
            library = pathlib.Path(directory) / "libtranscribe.so"
            model.write_bytes(b"model")
            library.write_bytes(b"library")
            fake = FakeNativeLibrary()
            engine = asr_engine.GigaamNativeEngine(model_path=model, library_path=library, library_loader=lambda path: fake)
            engine.load()
            pcm = struct.pack("<f", 0.5)
            with fake_converter(duration=1.0, pcm=pcm) as audio:
                result = engine.transcribe(audio, language="ru")
            self.assertEqual(result.text, "native transcript")
            self.assertEqual(result.language, "ru")
            self.assertEqual(result.segments, ({"id": 0, "start": 0.1, "end": 0.9, "text": "native transcript"},))
            self.assertEqual(fake.init_calls, 1)
            self.assertEqual(fake.open_calls, [(os.fsencode(model), None, None)])
            self.assertEqual(fake.run_calls, [(77, pcm, 1, b"ru")])
            self.assertEqual(ctypes.sizeof(asr_engine.TranscribeRunParams), 104)
            self.assertEqual(ctypes.sizeof(asr_engine.TranscribeSegment), 56)
            engine.unload()
            self.assertEqual(fake.free_calls, [77])

    def test_cli_backend_missing_model_fails_closed(self):
        engine = asr_engine.GigaamCliEngine(model_path=pathlib.Path("missing.gguf"), binary="transcribe-cli", runner=lambda *a, **k: None)
        with self.assertRaises(asr_engine.BackendUnavailable):
            engine.load()

    def test_onnx_backend_loads_vad_only_for_long_audio(self):
        class FakeModel:
            def __init__(self):
                self.vad = None
                self.calls = []

            def with_vad(self, vad):
                self.vad = vad
                return self

            def recognize(self, waveform, **kwargs):
                self.calls.append((waveform, kwargs))
                if self.vad is not None:
                    return [type("Segment", (), {"text": "first"})(), type("Segment", (), {"text": "second"})()]
                return "short text"

        class FakeOnnxModule:
            def __init__(self):
                self.model = FakeModel()
                self.vad_loads = 0
                self.model_names = []

            def load_model(self, name):
                self.model_names.append(name)
                return self.model

            def load_vad(self, name):
                self.vad_loads += 1
                return object()

        class FakeNumpy:
            @staticmethod
            def frombuffer(payload, dtype):
                return {"payload": payload, "dtype": dtype}

        fake = FakeOnnxModule()
        engine = asr_engine.OnnxAsrEngine(model="gigaam-v3-e2e-rnnt", module_loader=lambda: fake, numpy_loader=lambda: FakeNumpy)
        engine.load()
        self.assertEqual(fake.model_names, ["gigaam-v3-e2e-rnnt"])
        with fake_converter(duration=10) as short_audio:
            self.assertEqual(engine.transcribe(short_audio).text, "short text")
        self.assertEqual(fake.vad_loads, 0)
        with fake_converter(duration=30) as long_audio:
            self.assertEqual(engine.transcribe(long_audio).text, "first second")
        self.assertEqual(fake.vad_loads, 1)
        self.assertEqual(fake.model.calls[0][0]["dtype"], "<f4")
        self.assertEqual(fake.model.calls[0][1]["sample_rate"], 16000)
        engine.unload()

    def test_unknown_backend_fails_closed(self):
        config = asr_engine.EngineConfig(backend="unknown")
        with self.assertRaisesRegex(ValueError, "unsupported ASR backend"):
            asr_engine.create_backend(config)


class StaticArtifactTest(unittest.TestCase):
    def test_systemd_template_contract(self):
        unit = pathlib.Path(__file__).resolve().parents[2] / "ops" / "local" / "df-voice-asr.service.in"
        text = unit.read_text(encoding="utf-8")
        self.assertIn("127.0.0.1", text)
        self.assertIn("44130", text)
        self.assertIn("MemoryMax=900M", text)
        self.assertIn("NoNewPrivileges=true", text)
        self.assertIn("PrivateTmp=true", text)
        environment_file_pos = text.index("EnvironmentFile=-%h/.config/darkfactory/voice-asr.env")
        self.assertGreater(environment_file_pos, text.index('Environment="ASR_HOST=127.0.0.1"'))
        self.assertGreater(environment_file_pos, text.index('Environment="TRANSCRIBE_BACKENDS=cpu"'))
        self.assertNotRegex(text, r"[\u0400-\u04FF]")

    def test_voice_asr_files_have_no_secret_shapes_or_private_hostnames(self):
        root = pathlib.Path(__file__).resolve().parent
        for path in sorted(root.iterdir()):
            if path.is_file():
                text = path.read_text(encoding="utf-8")
                self.assertNotRegex(text, r"(?i)(api[_-]?key|token)\s*=\s*['\"]?[A-Za-z0-9_=-]{16,}")


if __name__ == "__main__":
    unittest.main()
