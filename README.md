<p align="center"><img src="src/renderer/brand/lockup-dark.svg" width="320" alt="Iapyx Labs"></p>

# Iapyx Create

A free, open-source desktop app for **simple talking-head videos**. Write the title and script, film yourself, drop the footage folder and your music in, and it puts the video together. Then grade the color, watch it, leave notes at timestamps, and let Claude revise the edit from your notes. Render, and archive everything when you're done.

| # | Page | What you do |
|---|------|-------------|
| 1 | **Title & thumbnail** | Working title (Claude can suggest some from your script), notes, thumbnail framing: import an image, drag to move, scroll to zoom, export at YouTube's 3840×2160 (Shorts 2160×3840) |
| 2 | **Script** | Write it, see the word count and time on camera, get honest notes from Claude before you film |
| 3 | **Footage & music** | Pick the folder you filmed into and add your music files. **Put it together** cuts out the pauses (jump cuts), joins the clips in recording order, and lays the music under your voice, dipping it while you talk |
| 4 | **Color** | Looks (Warm, Cool, Punchy, Film, Moody, Bright, Black & white) and sliders for exposure, contrast, saturation, warmth, tint, shadows, highlights and vignette, with a before/after frame. Each camera gets its own grade. Camera log conversion (Sony S-Log3) to Rec.709, an optional .cube LUT, and optional automatic matching of a second camera to the main one |
| 5 | **Layer 1: Main** | The talking and the music: trim each part by 0.1 s, remove parts, **Ums and uhs**: lists each one with the words around it so you can play it and tick which to cut, pick and match music |
| 6 | **Layer 2: Angles** | Which camera shows each part; redo the angles automatically (cameras lined up by sound) |
| 7 | **Layer 3: Footage** | B-roll from your footage library over what you say (whole video or just the part you're on), and inserts: full-screen photos/clips after the talking over one of your songs |
| 8 | **Layer 4: Touches** | Per-part transitions (fade from black, dip to black, white flash) and punch-in zooms, by hand or suggested by Claude |
| 9 | **Final review** | Watch it all. Every layer page has notes (**N** to add one, **I**/**O** to mark a stretch, **X** to cut) and **Revise** changes only that layer; notes here can change anything. Undo on every page |
| 10 | **Render** | YouTube 1080p, YouTube 4K, or vertical 1080×1920. Optional fundraiser end card with a QR code |
| 11 | **Archive** | Copies the footage folder to the archive drive's footage folder (e.g. `E:\Footage\<shoot>`) and the project to `<archive>\_Master Backup\…`, each file checked with SHA-256 |

Plus a **Footage library** (shared by all projects): every video in your footage folders, described by Claude from a few frames, searchable, and used to find b-roll.

Your footage is never moved, renamed or deleted. Projects only store paths to it.

## Quick start (Windows)

1. Install [Node.js 22+](https://nodejs.org) and [Git](https://git-scm.com).
2. ```
   git clone https://github.com/mjjbuilder/iapyx-create
   cd iapyx-create
   npm install
   npm start
   ```
3. Install [Claude Code](https://claude.com/claude-code), run `claude` once in a terminal and sign in with your Claude account. Then open **Setup**, press **Test**, and check the drive letters.

ffmpeg comes bundled. If `npm start` says Electron isn't installed, run `node node_modules/electron/install.js` once. To build an installer: `npm run dist`.

## Claude

The app runs Claude through Claude Code on your PC (`claude -p`, no tools, structured JSON answers), so it uses your Claude subscription (Pro or Max) rather than API credits. Big jobs count toward your plan's usage limits. It's used for these things:

- **Clean up retakes and flubs** (Footage & music, on by default): your clips are transcribed (ElevenLabs), and Claude keeps the best take of each part, dropping stumbles, restarts, repeats and chatter, so it plays as one smooth take. It follows your script if there is one, otherwise the order you filmed in. Pauses inside the kept takes are cut from the word timings.
- **Two cameras**: put each camera's clips in its own subfolder of the footage folder. The app picks the camera with the loudest voice as the main one (you can change it), lines the other camera up with it by matching their sound, and switches the picture to the other angle at cuts, so jumps between takes don't show. Sound always comes from the main camera. Notes can ask for the other angle anywhere.
- **Match music to the video**: Claude can't hear audio, so the app first measures each song on your computer: energy second by second, tempo, how bright it sounds, and its quiet, building, peak and outro sections (cached in `.iapyx/music`). Claude gets those song shapes plus what you say (the transcript), 12 frames from the cut and the b-roll, and places cues: a song, where to start inside it, when it plays in the video, its level and fades. Quiet parts go under heavy moments, builds under turning points, peaks on the big lines, and the video can end on a song's real ending. Cues are tied to your words, so they move with the edit. Notes can change them ("different song here"), and **Songs in order** goes back to the simple playlist.
- **Revise from notes**: Claude gets your open notes (with where each one falls in the edit and in the source clip), the current edit, color and music settings, and your script for context. It sends back a complete new edit, which the app checks before using it. Each note gets a short reply saying what was done, or why it couldn't be (Claude can't see the picture or hear the audio, so it works from your notes and the timing).
- **Title ideas** from your script and notes.
- **Script notes** before you film.

The default model is Claude Opus 5.5; you can pick Sonnet 5.5 or Haiku 5.5 in Setup, which use less of your limits.

- **Footage library**: Claude describes each clip from 4 small frames, 6 clips per request, one request at a time, and at most 300 clips each time you press Describe (newest first), so a big archive doesn't burn through your limits in one go. If you hit the limit it stops and keeps what's done. Each clip is described once and the index is kept in the app's data folder.
- **Find b-roll**: Claude reads what you say (with times) and the library's descriptions, and places cutaways that show what you're talking about. B-roll is tied to your words, so it moves with them when the edit changes.

**Transcription** uses ElevenLabs Scribe with your ElevenLabs key (about $0.20 per hour of audio). Each talking-head clip is transcribed once and saved in the project's `transcripts` folder.

Everything else (putting it together, color, preview, render, archive) runs on your PC with no AI.

## Project folders

```
My Video/
  project.json     title, thumbnail framing, footage folder, clips, music, the edit,
                   color, review notes, fundraiser card, render format
  script.md  brief.md  description.md
  assets/music        your music (copied in; originals untouched)
  assets/thumbnails   thumbnail images
  exports/            finished videos and thumbnails
  shoots.txt          which footage folders this video used (written by Archive)
  archive-log.txt     what Archive copied and where
  .iapyx/             preview and render cache (safe to delete; Archive has a button)
```

The edit is a list of segments `{clip, in, out}`. Projects made with the older 10-stage version open fine: the title, thumbnail, script, fundraiser card and music come across.

## How it renders

Each piece of the edit is encoded once (graded, scaled, constant frame rate) and cached by its content, so a revision only re-encodes the parts that changed. Pieces are cut on one frame grid with their sound trimmed to match, so picture and sound never drift apart. Missing pieces are built several at a time, and encoded on an NVIDIA GPU (NVENC) when there is one, otherwise with x264. Pieces are joined without re-encoding. Then one pass mixes the music (Claude's cues if you matched music, otherwise the playlist looped to cover the video; ducked under speech, muted where notes asked, faded), evens out the voice with gentle compression, and sets one fixed loudness for the whole video (-14 LUFS) with a peak limiter. The preview uses the same steps at 720p, so what you review is what you get (rebuild it after updating the app).

Only one build runs per project at a time (`.iapyx/build.lock`); a second one is refused with a message.

## Planned updates

- Faster renders: decode camera footage on the GPU with correct full-range levels, run the color steps on the GPU, and build slideshow pieces in parallel like the talking pieces. The goal is a 16-minute 4K video in about 5 minutes.
- Chapters for the description, generated from the transcript and the edit.
- A warning when the preview was made by an older version of the app, and a one-click "Update preview".
- Smarter matching of a second camera: match skin and neutral areas after the log conversion, not the whole frame.
- Per-shot color adjustments (brighten or warm one take) on top of the camera grade.
- More camera log profiles (Canon C-Log, Panasonic V-Log, Apple Log, etc.).
- Upload to YouTube from the app: title, description, chapters, thumbnail and schedule.

Known bugs and rough edges are listed in [KNOWN_ISSUES.md](KNOWN_ISSUES.md).

## Development

```
npm test        # builds, revises, renders and archives a test video from generated media
npm start
```

Code map: `src/main` (Electron main process and IPC), `src/core` (`edit.js` the edit model, `build.js` preview/render, `grade.js` color, `claude.js` the Claude Code bridge, `archive.js`), `src/renderer` (UI, plain JS, no build step).

## License

MIT. Bundled fonts (Inter, Space Grotesk) are under the SIL Open Font License.

## Troubleshooting

- **"Footage not found"**: the drive with the footage isn't plugged in, or the folder was renamed. Pick it again on Footage & music.
- **Pauses cut too much or too little**: on Footage & music, raise or lower *Cut pauses longer than*, or set *Silence level* lower (e.g. -45) if quiet words get cut. Then put it together again (Undo brings the old edit back).
- **Claude Code is not signed in / not found**: open a terminal, run `claude`, sign in, then press Test in Setup.
- **Usage limit reached**: wait for your plan's limit to reset, then press the button again. Nothing is lost.
