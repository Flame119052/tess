"""Persistent stdin/stdout JSON-line expressive TTS sidecar (Chatterbox nano MLX, Qwen3-TTS MLX).

Models load lazily on the first synthesize for each engine. Startup, status and close use only the
stdlib, so the protocol works even when the MLX packages are missing.

Protocol:
  Startup:  {"ok": true, "ready": true, "engine": "chatterbox-nano-mlx"}
  Request:  {"cmd": "status"}
  Response: {"ok": true, "engine": "...", "loadedEngines": [...]}
  Request:  {"cmd": "synthesize", "engine": "qwen3-tts-mlx", "text": "...", "voice": "Vivian",
             "rate": 1.0, "direction": "tired, let it sit", "exaggeration": 0.35,
             "rateScale": 0.92, "tags": ["[sigh]"], "leadingBeatMs": 0, "trailingBeatMs": 500}
  Response: {"ok": true, "wav_b64": "...", "sample_rate": 24000, "rate_applied": false,
             "tags_applied": [], "metrics": {"model_load_ms": ..., "time_to_first_audio_ms": ...,
             "total_ms": ..., "rss_bytes": ..., "duration_seconds": ..., "engine": "...", "model": "..."}}
  Request:  {"cmd": "close"}
  Response: {"ok": true, "closed": true}
"""
import argparse
import base64
import inspect
import io
import json
import os
import sys
import time

CHATTERBOX_ENGINE = "chatterbox-nano-mlx"
QWEN_ENGINE = "qwen3-tts-mlx"
ENGINES = (CHATTERBOX_ENGINE, QWEN_ENGINE)
CHATTERBOX_MODEL = "chatterbox-turbo-nano"
QWEN_MODEL = "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"
QWEN_DEFAULT_SPEAKER = "Vivian"
FALLBACK_SAMPLE_RATE = 24000
MAX_BEAT_MS = 900

# Chatterbox Turbo's paralinguistic vocabulary. Anything else is dropped rather than spoken literally.
LEADING_TAGS = ("[sigh]", "[gasp]", "[groan]", "[cough]", "[sniff]", "[clear throat]")
TRAILING_TAGS = ("[laugh]", "[chuckle]")
SUPPORTED_TAGS = LEADING_TAGS + TRAILING_TAGS
MAX_TAGS = 2

CHATTERBOX_IMPORTS = (
    ("chatterbox.tts_turbo_mlx", "ChatterboxTurboMLX"),
    ("chatterbox.tts_mlx", "ChatterboxTTSMLX"),
)


class DependencyMissing(Exception):
    pass


def claim_protocol_stdout():
    """Keep fd 1 for JSON lines only; route Python and native library prints to stderr."""
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
    sys.stdout.flush()
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    return protocol


PROTOCOL_OUT = sys.stdout


def write_json(payload: dict) -> None:
    PROTOCOL_OUT.write(json.dumps(payload, separators=(",", ":")) + "\n")
    PROTOCOL_OUT.flush()


def elapsed_ms(started: float) -> int:
    return int(round((time.perf_counter() - started) * 1000))


def peak_rss_bytes():
    try:
        import resource
    except ImportError:
        return None
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(peak if sys.platform == "darwin" else peak * 1024)


def number(req: dict, key: str, default: float, low: float, high: float) -> float:
    try:
        value = float(req.get(key, default))
    except (TypeError, ValueError):
        return default
    if value != value or value in (float("inf"), float("-inf")):
        return default
    return min(high, max(low, value))


def supported_tags(raw) -> list:
    if not isinstance(raw, list):
        return []
    tags = []
    for tag in raw:
        if isinstance(tag, str) and tag in SUPPORTED_TAGS and tag not in tags:
            tags.append(tag)
    return tags[:MAX_TAGS]


def place_tags(text: str, tags: list) -> tuple:
    """Put a leading tag (sigh, gasp...) before the line and a laugh after the first sentence."""
    applied = [tag for tag in tags if tag not in text]
    lead = [tag for tag in applied if tag in LEADING_TAGS][:1]
    trail = [tag for tag in applied if tag in TRAILING_TAGS][:1]
    result = text
    if trail:
        cut = next((i + 1 for i, ch in enumerate(result) if ch in ".!?" and i + 1 < len(result)), None)
        if cut is None:
            result = f"{result} {trail[0]}"
        else:
            result = f"{result[:cut]} {trail[0]}{result[cut:]}"
    if lead:
        result = f"{lead[0]} {result}"
    return result, lead + trail


def accepted_kwargs(fn, kwargs: dict) -> dict:
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return dict(kwargs)
    if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return dict(kwargs)
    return {key: value for key, value in kwargs.items() if key in params}


def call_with_optional_kwargs(fn, required: dict, optional: dict):
    """Pass optional kwargs the callee accepts; retry with only required ones if it still rejects them."""
    chosen = accepted_kwargs(fn, optional)
    try:
        return fn(**required, **chosen), chosen
    except TypeError as exc:
        if not chosen or "argument" not in str(exc):
            raise
        return fn(**required), {}


class Engines:
    def __init__(self) -> None:
        self.models = {}

    def load(self, engine: str):
        if engine in self.models:
            return self.models[engine], 0
        started = time.perf_counter()
        model = self._load_chatterbox() if engine == CHATTERBOX_ENGINE else self._load_qwen()
        self.models[engine] = model
        return model, elapsed_ms(started)

    @staticmethod
    def _load_chatterbox():
        errors = []
        for module_name, class_name in CHATTERBOX_IMPORTS:
            try:
                module = __import__(module_name, fromlist=[class_name])
                model_class = getattr(module, class_name)
                break
            except (ImportError, AttributeError) as exc:
                errors.append(f"{module_name}.{class_name}: {exc}")
        else:
            raise DependencyMissing(f"chatterbox-mlx ({'; '.join(errors)})")
        return model_class.from_pretrained(nano=True)

    @staticmethod
    def _load_qwen():
        try:
            from mlx_audio.tts.utils import load_model
        except Exception as exc:
            raise DependencyMissing(f"mlx-audio ({exc})") from exc
        return load_model(QWEN_MODEL)


def model_sample_rate(model) -> int:
    for attr in ("sr", "sample_rate", "sampling_rate"):
        value = getattr(model, attr, None)
        if isinstance(value, int) and value > 0:
            return value
    return FALLBACK_SAMPLE_RATE


def is_audio_array(value) -> bool:
    return hasattr(value, "shape") or isinstance(value, (list, tuple)) and value and isinstance(value[0], float)


def synthesize_chatterbox(model, req: dict, text: str, speed: float, exaggeration: float, started: float):
    tagged_text, tags_applied = place_tags(text, supported_tags(req.get("tags")))
    voice = req.get("voice")
    optional = {
        "exaggeration": exaggeration,
        "cfg_weight": 0.3 if exaggeration >= 0.7 else 0.5,
        "speed": speed,
    }
    if isinstance(voice, str) and os.path.isfile(voice):
        optional["audio_prompt_path"] = voice
    output, used = call_with_optional_kwargs(model.generate, {"text": tagged_text}, optional)
    chunks, first_audio_ms = [], None
    for chunk in [output] if is_audio_array(output) else output:
        audio = getattr(chunk, "audio", chunk)
        if first_audio_ms is None:
            first_audio_ms = elapsed_ms(started)
        chunks.append(audio)
    rate = getattr(output, "sample_rate", None) or model_sample_rate(model)
    return chunks, int(rate), first_audio_ms, "speed" in used, tags_applied


def synthesize_qwen(model, req: dict, text: str, speed: float, started: float):
    voice = req.get("voice")
    direction = req.get("direction")
    required = {
        "text": text,
        "speaker": voice if isinstance(voice, str) and voice else QWEN_DEFAULT_SPEAKER,
        "language": "English",
    }
    if isinstance(direction, str) and direction.strip():
        required["instruct"] = direction.strip()
    results, used = call_with_optional_kwargs(model.generate_custom_voice, required, {"speed": speed})
    chunks, first_audio_ms, rate = [], None, None
    for result in [results] if is_audio_array(results) else results:
        audio = getattr(result, "audio", result)
        if first_audio_ms is None:
            first_audio_ms = elapsed_ms(started)
        rate = rate or getattr(result, "sample_rate", None)
        chunks.append(audio)
    return chunks, int(rate or model_sample_rate(model)), first_audio_ms, "speed" in used, []


def synthesize(engines: Engines, default_engine: str, req: dict) -> dict:
    engine = req.get("engine") or default_engine
    if engine not in ENGINES:
        return {"ok": False, "error": f"unsupported_engine: {engine}"}
    text = req.get("text")
    if not isinstance(text, str) or not text.strip():
        return {"ok": False, "error": "empty_text"}
    try:
        import numpy as np
        import soundfile as sf
    except Exception as exc:
        raise DependencyMissing(str(exc)) from exc

    started = time.perf_counter()
    model, model_load_ms = engines.load(engine)
    generation_started = time.perf_counter()
    speed = number(req, "rate", 1.0, 0.5, 2.0) * number(req, "rateScale", 1.0, 0.85, 1.2)
    if engine == CHATTERBOX_ENGINE:
        exaggeration = number(req, "exaggeration", 0.5, 0.0, 1.0)
        chunks, sample_rate, first_audio_ms, rate_applied, tags_applied = synthesize_chatterbox(
            model, req, text.strip(), speed, exaggeration, generation_started
        )
        model_name = CHATTERBOX_MODEL
    else:
        chunks, sample_rate, first_audio_ms, rate_applied, tags_applied = synthesize_qwen(
            model, req, text.strip(), speed, generation_started
        )
        model_name = QWEN_MODEL
    if not chunks:
        return {"ok": False, "error": "no_audio_generated"}

    audio = np.concatenate([np.asarray(chunk, dtype=np.float32).reshape(-1) for chunk in chunks])
    lead = np.zeros(int(sample_rate * number(req, "leadingBeatMs", 0, 0, MAX_BEAT_MS) / 1000), dtype=np.float32)
    trail = np.zeros(int(sample_rate * number(req, "trailingBeatMs", 0, 0, MAX_BEAT_MS) / 1000), dtype=np.float32)
    audio = np.clip(np.concatenate([lead, audio, trail]), -1.0, 1.0)
    buffer = io.BytesIO()
    sf.write(buffer, audio, sample_rate, format="WAV", subtype="PCM_16")
    return {
        "ok": True,
        "wav_b64": base64.b64encode(buffer.getvalue()).decode("ascii"),
        "sample_rate": sample_rate,
        "rate_applied": rate_applied,
        "tags_applied": tags_applied,
        "metrics": {
            "model_load_ms": model_load_ms,
            "time_to_first_audio_ms": first_audio_ms,
            "total_ms": elapsed_ms(started),
            "rss_bytes": peak_rss_bytes(),
            "duration_seconds": round(len(audio) / sample_rate, 3),
            "engine": engine,
            "model": model_name,
        },
    }


def main() -> int:
    global PROTOCOL_OUT
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine", default=CHATTERBOX_ENGINE, choices=ENGINES)
    args = parser.parse_args()

    PROTOCOL_OUT = claim_protocol_stdout()
    engines = Engines()
    write_json({"ok": True, "ready": True, "engine": args.engine})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "status":
                write_json({"ok": True, "engine": args.engine, "loadedEngines": sorted(engines.models)})
            elif cmd == "synthesize":
                write_json(synthesize(engines, args.engine, req))
            elif cmd == "close":
                write_json({"ok": True, "closed": True})
                return 0
            else:
                write_json({"ok": False, "error": f"unknown_cmd: {cmd}"})
        except DependencyMissing as exc:
            write_json({"ok": False, "error": f"dependency_missing: {exc}"})
        except Exception as exc:
            write_json({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
