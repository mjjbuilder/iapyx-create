<p align="center"><img src="src/renderer/brand/lockup-dark.svg" width="320" alt="Iapyx Labs"></p>

# Iapyx Create

A free, open-source desktop studio that takes one video from idea to upload, with AI helping at every step and **running on your own GPU by default**.

It follows the way a creator actually works:

| # | Stage | What you do | AI that helps (local by default) |
|---|-------|-------------|------------------|
| 1 | **Title & thumbnail** | Working title, brief, thumbnail | Title and thumbnail ideas, thumbnail images |
| 2 | **Music** | Paste Spotify/YouTube references, generate a royalty-free soundtrack, build a playlist that keeps playing while you work | References → style prompt; ACE-Step music |
| 3 | **Script** | Write while the music plays; word count and read time | Outline, hooks, tighten, honest notes, shot list |
| 4 | **Shot list & footage** | Film what's missing; link shoot folders from your drives | — |
| 5 | **Voiceover** | Record takes against a scrolling teleprompter | Transcription for captions |
| 6 | **AI footage** | Turn script beats into b-roll, or animate old photos | Scene prompts; Wan 2.2 / LTX-Video |
| 7 | **Edit** | Library with ratings and notes, I/O marking, timeline of clips, photos (Ken Burns), title cards, overlays (text, lower thirds, subscribe button, popup images), music and voice tracks | Silence cutting, transcripts, Claude Code can edit the timeline |
| 8 | **Premiere & feedback** | Fast draft render, watch with family, timestamped notes | Notes → edit plan |
| 9 | **Render & publish** | Final render per platform, captions, fundraiser/charity card with QR, description with chapters | Description draft |
| 10 | **Wrap-up** | Log footage used, copy to your master drive, back up, mark posted | — |

Your footage is never moved, renamed or deleted. Projects only store paths to it.

## Quick start (Windows)

1. Install [Node.js 22+](https://nodejs.org) and [Git](https://git-scm.com).
2. ```
   git clone https://github.com/mjjbuilder/iapyx-create
   cd iapyx-create
   npm install
   npm start
   ```
3. The first launch opens **AI setup**. It detects your GPU and suggests a model for each task.

ffmpeg comes bundled. To build an installer: `npm run dist` (creates `dist/Iapyx Create Setup.exe`).

## Local AI setup

Three free local runtimes cover everything. Install the ones you need; the setup page shows what's running and what's missing.

| Runtime | Used for | Install |
|---|---|---|
| [Ollama](https://ollama.com/download) | Writing (script, titles, descriptions, feedback) | Install, then press **Download** next to the model in AI setup |
| [ComfyUI](https://www.comfy.org/download) | Music, images, video | Install, then for each task: **Templates** → pick the template named in AI setup → run it once (ComfyUI downloads the model) → **Workflow → Export (API)** → **Import workflow…** in AI setup |
| [faster-whisper](https://github.com/SYSTRAN/faster-whisper) | Transcription | Python 3.10+, then **Install (pip)** in AI setup |

### Which model for which job

Picked automatically from your biggest GPU. Everything listed allows commercial use of the output.

| Task | 32 GB (RTX 5090) | 24 GB (RTX 3090 Ti / 4090) | 12 GB | CPU |
|---|---|---|---|---|
| Writing | Qwen3 32B | Qwen3 32B | Qwen3 14B | Qwen3 4B |
| Transcription | Whisper large-v3 | Whisper large-v3 | Whisper large-v3 | Whisper small |
| Music | ACE-Step 3.5B | ACE-Step 3.5B | ACE-Step 3.5B | — |
| Images | FLUX.1 [schnell] | FLUX.1 [schnell] | FLUX.1 [schnell] | — |
| Video | Wan 2.2 14B | Wan 2.2 5B | Wan 2.2 5B / LTX-Video | — |

Not offered on purpose: MusicGen and Stable Audio Open (non-commercial or revenue-capped weights) and FLUX.1 [dev] (non-commercial).

**Two PCs?** Run ComfyUI on the bigger GPU with `--listen` and put its address (e.g. `http://192.168.1.20:8188`) in AI setup. The app keeps editing on one machine while the other renders AI video. Ollama works the same way with `OLLAMA_HOST=0.0.0.0`.

### Custom workflows

Any ComfyUI workflow works. The app finds the prompt, seed, duration, frame count and size and fills them in. For full control, type `{{prompt}}`, `{{negative}}`, `{{lyrics}}`, `{{seconds}}`, `{{frames}}`, `{{width}}`, `{{height}}`, `{{seed}}` or `{{image}}` into any field before exporting.

### Cloud (optional)

Off by default. Pick a cloud backend per task in AI setup and add a key:

- **ElevenLabs Music**: royalty-free music cleared for commercial use on paid plans.
- **Replicate**: any hosted image or video model (model names editable in `settings.json`).
- **Luma Dream Machine**: video.

Keys stay on your PC in the app's settings file.

## The assistant

The right-hand pane talks to either:

- **Local model** (Ollama): private, free, sees your brief and script.
- **Claude Code**: uses your Claude subscription through the `claude` CLI, no API key. It runs inside the project folder and can edit `project.json`, so you can ask it to build a rough cut from the transcripts, move clips, or add overlays. Install from [claude.com/claude-code](https://claude.com/claude-code) and run `claude` once to log in.

## Project folders

A project is a normal folder you can open in Explorer or Git:

```
For Dad/
  project.json     timeline, overlays, music and voice tracks, fundraiser card, export format
  library.json     every clip/photo/audio file found in the linked shoot folders
  brief.md  script.md  shotlist.md  feedback.md  description.md
  CLAUDE.md        explains the format to Claude Code
  assets/          music, thumbnails, generated video, voiceover, popup images
  exports/         finished renders
  .iapyx/          thumbnails, preview copies, transcripts, render scratch
```

Paths inside `project.json` can be absolute (footage on `D:\Footage\…`) or relative to the project (`assets\music\track.mp3`). The full schema is in [`src/core/project-claude.md`](src/core/project-claude.md).

## How rendering works

`src/core/render.js` renders each timeline part to a normalized segment (size, frame rate, 48 kHz stereo), joins them, then does one final pass for overlays, captions, music ducked under speech, and loudness normalization (-14 LUFS for YouTube). All text is drawn with libass using the bundled Space Grotesk font, so it looks the same on every machine.

## Development

```
npm test        # renders a test video from generated media and checks the result
npm start
```

Code map: `src/main` (Electron main process and IPC), `src/core` (projects, media, render, AI routing), `src/renderer` (UI, plain JS, no build step), `scripts/transcribe.py`.

## License

MIT. Bundled fonts (Inter, Space Grotesk) are under the SIL Open Font License. Models you download keep their own licenses.

## Troubleshooting

- **A clip won't preview** (common with 4K HEVC from mirrorless cameras): click *Make preview copy* in Edit. Renders always use the original file.
- **Render says a filter is missing**: set `ffmpegPath` in `settings.json` (AI setup shows its folder) to a full ffmpeg build, e.g. from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/).
- **ComfyUI rejected the workflow**: make sure you used *Export (API)*, and that the template runs in ComfyUI on its own first.
- **Claude Code not found**: install it, run `claude` once in a terminal to log in, or set the full path in AI setup.
