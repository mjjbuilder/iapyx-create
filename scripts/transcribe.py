"""Local transcription with faster-whisper (MIT). Used by Iapyx Create.

    python transcribe.py <media file> <out.json> [model]

Install once:  python -m pip install faster-whisper
GPU: on an NVIDIA card it uses CUDA if the CUDA 12 libraries are available
(python -m pip install nvidia-cublas-cu12 nvidia-cudnn-cu12), otherwise CPU.
"""
import json
import sys


def main():
    src, out = sys.argv[1], sys.argv[2]
    model_name = sys.argv[3] if len(sys.argv) > 3 else "small"
    from faster_whisper import WhisperModel

    model = None
    for device, compute in (("cuda", "float16"), ("cpu", "int8")):
        try:
            model = WhisperModel(model_name, device=device, compute_type=compute)
            segments, info = model.transcribe(src, word_timestamps=True, vad_filter=True)
            segments = list(segments)
            break
        except Exception as e:  # no CUDA libs, fall back to CPU
            print(f"{device} failed: {e}", file=sys.stderr)
            model = None
    if model is None:
        sys.exit("Transcription failed on GPU and CPU")
    data = {
        "language": info.language,
        "model": model_name,
        "segments": [
            {
                "start": round(s.start, 2),
                "end": round(s.end, 2),
                "text": s.text.strip(),
                "words": [{"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word} for w in (s.words or [])],
            }
            for s in segments
        ],
    }
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    print(json.dumps({"segments": len(data["segments"]), "language": info.language}))


if __name__ == "__main__":
    main()
