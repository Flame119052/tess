"""Persistent stdin/stdout JSON-lines SenseVoiceSmall second-opinion sidecar."""
import argparse
import base64
import json
import sys


def write_json(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def clean_token(value):
    if value is None:
        return None
    text = str(value).strip()
    if text.startswith("<|") and text.endswith("|>"):
        text = text[2:-2]
    return text.lower() or None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--tokens", required=True)
    args = parser.parse_args()

    try:
        import numpy as np
        import sherpa_onnx
    except Exception as exc:
        write_json({"ok": False, "error": f"dependency_missing: {exc}"})
        return 1

    try:
        recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=args.model,
            tokens=args.tokens,
            num_threads=2,
            use_itn=True,
            debug=False,
        )
    except Exception as exc:
        write_json({"ok": False, "error": f"model_load_failed: {exc}"})
        return 1

    write_json({"ok": True, "ready": True})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "close":
                write_json({"ok": True, "closed": True})
                return 0
            if req.get("cmd") != "analyze_pcm":
                write_json({"ok": False, "error": "unknown_command"})
                continue
            pcm = np.frombuffer(base64.b64decode(req["pcm_int16_b64"]), dtype="<i2").astype(np.float32) / 32768.0
            rate = int(req.get("sample_rate", 16000))
            stream = recognizer.create_stream()
            stream.accept_waveform(rate, pcm)
            recognizer.decode_stream(stream)
            result = recognizer.get_result(stream)
            emotion = clean_token(getattr(result, "emotion", None))
            event = clean_token(getattr(result, "event", None))
            events = [] if event in (None, "unknown", "speech") else [event]
            write_json(
                {
                    "ok": True,
                    "emotion": emotion,
                    "events": events,
                    "text": getattr(result, "text", None) or None,
                }
            )
        except Exception as exc:
            write_json({"ok": False, "error": str(exc)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
