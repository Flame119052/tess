"""Persistent stdin/stdout JSON-line openWakeWord sidecar for Tess (Issue #9).

Protocol:
  Request:  {"cmd": "score", "pcm_int16_b64": "<base64 of N*1280 int16 LE samples at 16 kHz>"}
  Response: {"ok": true, "scores": [0.01, ...], "max_score": 0.01}
  Request:  {"cmd": "reset"}
  Response: {"ok": true}
  Request:  {"cmd": "status"}
  Response: {"ok": true, "model": "...", "frame_samples": 1280, "sample_rate": 16000}
"""
import argparse
import base64
import json
import sys


FRAME_SAMPLES = 1280
SAMPLE_RATE = 16000


def write_json(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="Path to trained tess.onnx openWakeWord model")
    args = parser.parse_args()

    try:
        import numpy as np
        from openwakeword.model import Model
        from openwakeword.utils import download_models
    except Exception as exc:
        write_json({"ok": False, "error": f"dependency_missing: {exc}"})
        return 1

    # Tess ships its own wake model; download only the shared preprocessors, not every official wake model.
    download_models(model_names=["__external_custom_model__"])
    model = Model(wakeword_models=[args.model], inference_framework="onnx")
    write_json({"ok": True, "ready": True, "model": args.model, "frame_samples": FRAME_SAMPLES, "sample_rate": SAMPLE_RATE})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "status":
                write_json({"ok": True, "model": args.model, "frame_samples": FRAME_SAMPLES, "sample_rate": SAMPLE_RATE})
            elif cmd == "reset":
                model.reset()
                write_json({"ok": True})
            elif cmd == "score":
                pcm_bytes = base64.b64decode(req["pcm_int16_b64"])
                samples = np.frombuffer(pcm_bytes, dtype="<i2")
                scores = []
                for start in range(0, len(samples) - FRAME_SAMPLES + 1, FRAME_SAMPLES):
                    frame = samples[start : start + FRAME_SAMPLES]
                    pred = model.predict(frame)
                    scores.append(round(float(max(pred.values())) if pred else 0.0, 5))
                write_json({"ok": True, "scores": scores, "max_score": max(scores) if scores else 0.0})
            else:
                write_json({"ok": False, "error": f"unknown_cmd: {cmd}"})
        except Exception as exc:
            write_json({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
