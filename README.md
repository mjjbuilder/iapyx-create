<p align="center"><img src="src/renderer/brand/lockup-dark.svg" width="320" alt="Iapyx Labs"></p>

# Iapyx Create

A free, open-source desktop studio that takes one video from idea to upload, with AI helping at every step and **running on your own GPU by default**.

It follows the way a creator actually works:

| # | Stage | What you do | AI that helps (local by default) |
|---|-------|-------------|------------------|
| 1 | **Title & thumbnail** | Working title, brief, thumbnail framing (drag to move, scroll to zoom, export at YouTube's 3840×2160 or Shorts 2160×3840) | Title and thumbnail ideas, Z-Image thumbnails |
| 2 | **Script** | Write the story; word count and read time | Outline, hooks, tighten, honest notes, shot list |
| 3 | **Music** | Score my script: music matched to the script's mood and length; reference songs by link, file or humming; playlist that keeps playing while you work | Script → music prompt; ACE-Step 1.5 or Stable Audio 3 |
| 4 | **Shot list & footage** | Film what's missing; link shoot folders from your drives | — |
| 5 | **Voiceover** | Record takes against a scrolling teleprompter | Transcription for captions |
| 6 | **AI footage** | Turn script beats into b-roll, or animate old photos | Scene prompts; Wan 2.2 |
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
3. The first launch opens **AI setup**. It detects your GPU, picks a model for each job, and **Install local AI** sets everything up.

ffmpeg comes bundled. If `npm start` says Electron isn't installed, run `node node_modules/electron/install.js` once. To build an installer: `npm run dist` (creates `dist/Iapyx Create Setup.exe`).

## Local AI: one click, nothing else to install

Open **AI setup** and click **Install local AI**. The app downloads, into its own folder only:

- [uv](https://github.com/astral-sh/uv) (a single-file Python manager) and a private Python 3.12. Your system Python, if any, is never touched.
- PyTorch with CUDA 12.8 (supports RTX 50-series) plus the AI libraries, about 6 GB once. They go straight into that private Python, with no virtual environments. On Windows it uses the signed python.org build, so the base install passes Smart App Control. Some library files (PyTorch, NumPy) are unsigned; if Smart App Control blocks them, the app says so and you can use the cloud options or turn Smart App Control off.

Each model then downloads the first time you use it (or press **Download now**). The app runs everything itself: [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5)'s music server, and `scripts/worker.py` for images, video, writing and captions, keeping one model in GPU memory at a time.

### Which model for which job

Picked automatically from your GPU. Every one allows commercial use of what it makes.

| Job | Model | License | Download | GPU |
|---|---|---|---|---|
| Music | ACE-Step 1.5 XL Turbo (or Turbo on smaller cards) | MIT | ~19 GB (~10 GB) | 20 GB+ (4 GB+) |
| Images | Z-Image Turbo | Apache 2.0 | ~21 GB | 12 GB+ |
| Video | Wan 2.2 TI2V 5B, 720p 24 fps, text or photo to video | Apache 2.0 | ~25 GB | 16 GB+ |
| Writing | Qwen3 8B / 4B / 1.7B | Apache 2.0 | 16 / 8 / 3 GB | 18 / 9 GB / CPU |
| Captions | Whisper large-v3 (faster-whisper) | MIT | ~3 GB | 5 GB+ or CPU |

**Is the music really free to use?** ACE-Step is MIT licensed and puts no claim on what it generates. Each track is generated new from your prompt, so it's yours to use in monetized videos. Like any generator, it can't promise a track never resembles an existing song; reference songs are only used to write a text prompt, never fed to the model.

### Cloud (optional)

Off by default. Pick a cloud backend per job in AI setup and add a key:

- **ElevenLabs Music**: cleared for commercial use on paid plans.
- **Replicate**: any hosted image or video model (model names editable in `settings.json`).
- **Luma Dream Machine**: video.

Keys stay on your PC in the app's settings file.

## The assistant

The right-hand pane talks to either:

- **Local model** (Qwen3, in the app): private, free, sees your brief and script.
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

Code map: `src/main` (Electron main process and IPC), `src/core` (projects, media, render, AI routing), `src/core/runtime` (the managed Python runtime), `src/renderer` (UI, plain JS, no build step), `scripts/worker.py` (local models).

## License

MIT. Bundled fonts (Inter, Space Grotesk) are under the SIL Open Font License. Models you download keep their own licenses.

## Troubleshooting

- **A clip won't preview** (common with 4K HEVC from mirrorless cameras): click *Make preview copy* in Edit. Renders always use the original file.
- **Render says a filter is missing**: set `ffmpegPath` in `settings.json` (AI setup shows its folder) to a full ffmpeg build, e.g. from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/).
- **Local AI install failed**: click Install again; it resumes. Downloads go to the app's folder (AI setup › Open models folder), so check that drive has ~80 GB free if you want every model.
- **Claude Code not found**: install it, run `claude` once in a terminal to log in, or set the full path in AI setup.
