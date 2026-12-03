"""Persistent stdin/stdout JSON-line WeSpeaker CAM++ speaker verification sidecar (Issue #10).

Protocol:
  Request:  {"cmd": "verify_pcm", "pcm_int16_b64": "...", "sample_rate": 16000}
  Request:  {"cmd": "verify_wav", "path": "/abs/path/clip.wav"}
  Response: {"ok": true, "isOwner": true, "score": 0.8412, "threshold": 0.7743}
"""
import argparse
import base64
import json
from pathlib import Path
import sys


def write_json(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="Path to wespeaker_en_voxceleb_CAM++_LM.onnx")
    parser.add_argument("--profile", required=True, help="Path to enrolled speaker profile.json")
    args = parser.parse_args()

    try:
        import numpy as np
        import sherpa_onnx
        import soundfile as sf
    except Exception as exc:
        write_json({"ok": False, "error": f"dependency_missing: {exc}"})
        return 1

    profile = json.loads(Path(args.profile).read_text())
    centroid = np.asarray(profile["centroid"], dtype=np.float32)
    centroid /= np.linalg.norm(centroid) + 1e-9
    threshold = float(profile["threshold"])

    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=args.model, num_threads=2)
    )
    write_json({"ok": True, "ready": True, "threshold": threshold, "model": Path(args.model).name})

    def score_audio(audio: "np.ndarray", rate: int) -> dict:
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=rate, waveform=audio.astype(np.float32))
        stream.input_finished()
        emb = np.asarray(extractor.compute(stream), dtype=np.float32)
        emb /= np.linalg.norm(emb) + 1e-9
        score = float(emb @ centroid)
        return {"ok": True, "isOwner": score >= threshold, "score": round(score, 4), "threshold": threshold}

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "status":
                write_json({"ok": True, "threshold": threshold, "enrolledClips": profile.get("enrolled_clips", 0)})
            elif cmd == "verify_wav":
                audio, rate = sf.read(req["path"], dtype="float32")
                write_json(score_audio(audio, rate))
            elif cmd == "verify_pcm":
                pcm = np.frombuffer(base64.b64decode(req["pcm_int16_b64"]), dtype="<i2").astype(np.float32) / 32768.0
                write_json(score_audio(pcm, int(req.get("sample_rate", 16000))))
            else:
                write_json({"ok": False, "error": f"unknown_cmd: {cmd}"})
        except Exception as exc:
            write_json({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
