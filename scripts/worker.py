"""Iapyx Create local AI worker.

Runs inside the app-managed Python env (see src/core/runtime/index.js). Reads one JSON
request per line on stdin, writes JSON lines on stdout:

    -> {"id": 1, "op": "image", "params": {...}}
    <- {"id": 1, "stage": "...", "pct": 0.4}     progress
    <- {"id": 1, "token": "..."}                 streamed text (op=write)
    <- {"id": 1, "done": true, "result": {...}}  or {"id": 1, "error": "..."}

Only one model stays in GPU memory at a time.
"""
import gc
import json
import os
import sys
import threading
import time
import traceback

OUT = sys.stdout
sys.stdout = sys.stderr  # libraries print to stderr; stdout is only our protocol
LOCK = threading.Lock()


def send(**m):
    with LOCK:
        OUT.write(json.dumps(m) + "\n")
        OUT.flush()


# Windows: let CTranslate2 (faster-whisper) find the CUDA/cuDNN DLLs that ship with PyTorch.
if sys.platform == "win32":
    try:
        import torch as _t
        os.add_dll_directory(os.path.join(os.path.dirname(_t.__file__), "lib"))
    except Exception:
        pass

import torch  # noqa: E402

CUDA = torch.cuda.is_available()
DEVICE = "cuda" if CUDA else "cpu"
VRAM_GB = torch.cuda.get_device_properties(0).total_memory / 1e9 if CUDA else 0

_loaded = {"key": None, "obj": None}


def unload():
    if _loaded["obj"] is not None:
        _loaded["obj"] = None
        _loaded["key"] = None
        gc.collect()
        if CUDA:
            torch.cuda.empty_cache()


def cached(key, loader):
    if _loaded["key"] != key:
        unload()
        _loaded["obj"] = loader()
        _loaded["key"] = key
    return _loaded["obj"]


def model_dir(repo):
    """Each model lives in its own plain folder: <runtime>/models/<org>--<name>.
    We don't use the Hugging Face cache layout because it needs symlinks, which
    normal Windows accounts can't create (WinError 1314)."""
    return os.path.join(os.environ.get("IAPYX_MODELS") or os.environ.get("HF_HOME", ""), repo.replace("/", "--"))


def ensure_download(rid, repo, approx_gb, label):
    """Download a Hugging Face repo once (no symlinks), reporting progress by folder size.
    Returns the local folder to load from."""
    d = model_dir(repo)
    marker = os.path.join(d, ".iapyx-complete")
    if os.path.exists(marker):
        return d
    from huggingface_hub import snapshot_download

    done = threading.Event()

    def watch():
        while not done.wait(2):
            size = 0
            for root, _, files in os.walk(d):
                for f in files:
                    try:
                        size += os.path.getsize(os.path.join(root, f))
                    except OSError:
                        pass
            gb = size / 1e9
            send(id=rid, stage=f"Downloading {label} ({gb:.1f} of ~{approx_gb} GB, first time only)", pct=min(0.99, gb / approx_gb))

    t = threading.Thread(target=watch, daemon=True)
    t.start()
    try:
        os.makedirs(d, exist_ok=True)
        snapshot_download(repo, local_dir=d)
        with open(marker, "w") as f:
            f.write(repo)
        return d
    finally:
        done.set()


def step_cb(rid, total, label):
    def cb(pipe, i, t, kw):
        send(id=rid, stage=f"{label} step {i + 1}/{total}", pct=(i + 1) / total)
        return kw
    return cb


# ---------------- ops ----------------

def op_download(rid, p):
    ensure_download(rid, p["repo"], p.get("gb", 10), p.get("label", p["repo"]))
    return {"ok": True}


def load_writer(rid, p):
    from transformers import AutoModelForCausalLM, AutoTokenizer

    repo = ensure_download(rid, p["model"], p.get("gb", 16), "writing model")

    def load():
        send(id=rid, stage="Loading the writing model onto the GPU", pct=0.5)
        tok = AutoTokenizer.from_pretrained(repo)
        kw = dict(torch_dtype=torch.bfloat16 if CUDA else torch.float32, device_map=DEVICE)
        if CUDA and p.get("gb", 0) > VRAM_GB - 6:
            # Bigger than the GPU can hold with room to spare: keep what fits on the GPU, rest in RAM.
            kw.update(device_map="auto", max_memory={0: f"{max(4, int(VRAM_GB - 5))}GiB", "cpu": "64GiB"})
        model = AutoModelForCausalLM.from_pretrained(repo, **kw)
        return tok, model

    return cached("write:" + repo, load)


def op_preload_write(rid, p):
    """Load the writing model ahead of time so the first answer starts right away."""
    load_writer(rid, p)
    return {"ok": True}


def op_write(rid, p):
    from transformers import TextIteratorStreamer

    tok, model = load_writer(rid, p)
    send(id=rid, stage="Writing")
    try:
        text = tok.apply_chat_template(p["messages"], tokenize=False, add_generation_prompt=True, enable_thinking=False)
    except TypeError:
        text = tok.apply_chat_template(p["messages"], tokenize=False, add_generation_prompt=True)
    inputs = tok([text], return_tensors="pt").to(model.device)
    streamer = TextIteratorStreamer(tok, skip_prompt=True, skip_special_tokens=True)
    kw = dict(**inputs, streamer=streamer, max_new_tokens=p.get("max_tokens", 2048), do_sample=True, temperature=0.7, top_p=0.8, top_k=20)
    th = threading.Thread(target=model.generate, kwargs=kw, daemon=True)
    th.start()
    out = []
    for piece in streamer:
        out.append(piece)
        send(id=rid, token=piece)
    th.join()
    return {"text": "".join(out)}


def dims(aspect, long_side, mult=16):
    a = float(aspect or 16 / 9)
    w, h = (long_side, long_side / a) if a >= 1 else (long_side * a, long_side)
    return int(round(w / mult) * mult), int(round(h / mult) * mult)


def op_image(rid, p):
    from diffusers import ZImagePipeline

    repo = ensure_download(rid, p["model"], p.get("gb", 21), "image model")

    def load():
        pipe = ZImagePipeline.from_pretrained(repo, torch_dtype=torch.bfloat16)
        if CUDA and VRAM_GB >= 24:
            pipe.to("cuda")
        elif CUDA:
            pipe.enable_model_cpu_offload()
        return pipe

    pipe = cached("image:" + repo, load)
    w, h = dims(p.get("aspect"), 1280)
    steps = 9
    seed = int(p.get("seed") or time.time()) % (2**31)
    gen = torch.Generator(DEVICE).manual_seed(seed)
    img = pipe(prompt=p["prompt"], height=h, width=w, num_inference_steps=steps, guidance_scale=0.0, generator=gen,
               callback_on_step_end=step_cb(rid, steps, "Painting")).images[0]
    os.makedirs(os.path.dirname(p["out"]), exist_ok=True)
    img.save(p["out"])
    return {"files": [p["out"]], "seed": seed}


def op_video(rid, p):
    from diffusers import AutoencoderKLWan, WanPipeline
    from diffusers.utils import export_to_video, load_image

    repo = ensure_download(rid, p["model"], p.get("gb", 25), "video model")

    def load():
        vae = AutoencoderKLWan.from_pretrained(repo, subfolder="vae", torch_dtype=torch.float32)
        pipe = WanPipeline.from_pretrained(repo, vae=vae, torch_dtype=torch.bfloat16)
        if CUDA and VRAM_GB >= 40:
            pipe.to("cuda")
        elif CUDA:
            pipe.enable_model_cpu_offload()
        return pipe

    pipe = cached("video:" + repo, load)
    w, h = dims(p.get("aspect"), 1280, 32)
    fps = int(p.get("fps") or 24)
    frames = int(p.get("frames") or 121)
    frames = max(5, min(121, 4 * round((frames - 1) / 4) + 1))
    steps = int(p.get("steps") or 40)
    kw = dict(prompt=p["prompt"], negative_prompt=p.get("negative") or "blurry, low quality, distorted, watermark, text, static",
              height=h, width=w, num_frames=frames, guidance_scale=5.0, num_inference_steps=steps,
              callback_on_step_end=step_cb(rid, steps, "Animating"))
    if p.get("image"):
        # Wan 2.2 5B is a text+image-to-video model: give it the start frame.
        from diffusers import WanImageToVideoPipeline
        i2v = WanImageToVideoPipeline.from_pipe(pipe)
        img = load_image(p["image"]).convert("RGB").resize((w, h))
        frames_out = i2v(image=img, **kw).frames[0]
    else:
        frames_out = pipe(**kw).frames[0]
    os.makedirs(os.path.dirname(p["out"]), exist_ok=True)
    export_to_video(frames_out, p["out"], fps=fps)
    return {"files": [p["out"]]}


def op_transcribe(rid, p):
    from faster_whisper import WhisperModel

    size = p.get("model", "large-v3")
    path = ensure_download(rid, f"Systran/faster-whisper-{size}", p.get("gb", 3), "speech model")

    def load():
        try:
            return WhisperModel(path, device="cuda", compute_type="float16") if CUDA else WhisperModel(path, device="cpu", compute_type="int8")
        except Exception as e:  # CUDA libs missing: CPU still works
            print("whisper on GPU failed, using CPU:", e, file=sys.stderr)
            return WhisperModel(path, device="cpu", compute_type="int8")

    model = cached("whisper:" + size, load)
    segments, info = model.transcribe(p["file"], word_timestamps=True, vad_filter=True)
    segs = []
    for s in segments:
        segs.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(),
                     "words": [{"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word} for w in (s.words or [])]})
        if info.duration:
            send(id=rid, stage=f"Transcribing {int(s.end)}s of {int(info.duration)}s", pct=min(1, s.end / info.duration))
    data = {"language": info.language, "model": size, "segments": segs}
    os.makedirs(os.path.dirname(p["out"]), exist_ok=True)
    with open(p["out"], "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    return {"segments": len(segs), "language": info.language}


def op_info(rid, p):
    return {"cuda": CUDA, "vram_gb": round(VRAM_GB, 1), "torch": torch.__version__,
            "gpu": torch.cuda.get_device_name(0) if CUDA else None}


def op_unload(rid, p):
    unload()
    return {"ok": True}


OPS = {k[3:]: v for k, v in globals().items() if k.startswith("op_")}


def main():
    send(ready=True, cuda=CUDA, vram_gb=round(VRAM_GB, 1))
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get("id")
        try:
            fn = OPS[req["op"]]
            result = fn(rid, req.get("params") or {})
            send(id=rid, done=True, result=result)
        except Exception as e:
            traceback.print_exc()
            msg = str(e)
            if "out of memory" in msg.lower():
                unload()
                msg = "The GPU ran out of memory. Close other GPU apps or pick a smaller model in AI setup. (" + msg[:200] + ")"
            send(id=rid, error=msg)


if __name__ == "__main__":
    main()
