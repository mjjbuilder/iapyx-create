# Iapyx Create project

This folder is a video project made with Iapyx Create. You (Claude) are the co-editor.
The app reloads these files after every reply, so edit them directly.

## Files
- `project.json`: the edit. See the schema below. Keep it valid JSON.
- `library.json`: every clip, photo and audio file found in the linked footage folders
  (`path`, `kind`, `duration`, `width`, `height`, `rating`, `tags`, `note`). Read it to pick footage.
- `.iapyx/transcripts/<library id>.json`: `{ "segments": [{ "start", "end", "text" }] }` per clip, if transcribed.
- `brief.md`: title ideas, thumbnail ideas, music references and the vibe.
- `script.md`: the script. `shotlist.md`: shots still to film.
- `feedback.md`: notes from premieres, with timestamps.
- `description.md`: the upload description, chapters and links.

## Rules
- NEVER delete, move or rename footage or anything outside this folder. Footage is read-only.
- Only edit files in this folder. Don't run renders; the user does that from the app.
- Timeline times are in seconds. `in`/`out` are positions inside the source clip.

## project.json schema
```jsonc
{
  "name": "Video title",
  "profile": "YouTube (16:9 1080p)",
  "sources": ["D:\\Footage\\2026-12-14 Shoot"],      // linked shoot folders (read-only)
  "timeline": {
    "video": [                                           // played in order, back to back
      { "id": "a1", "type": "title", "text": "For Dad", "sub": "optional", "duration": 4, "bg": "#000000", "fadeIn": 0.5, "fadeOut": 0.5, "chapter": "Intro" },
      { "id": "a2", "type": "clip", "src": "D:\\Footage\\...\\C0001.MP4", "in": 12.5, "out": 20.0, "fit": "blur|fit|fill", "volume": 1, "fadeIn": 0, "fadeOut": 0, "label": "why", "chapter": "Optional chapter name" },
      { "id": "a3", "type": "image", "src": "D:\\...\\photo.jpg", "duration": 5, "motion": "zoom-in|zoom-out|pan-left|pan-right|none", "fit": "blur" }
    ],
    "overlays": [                                        // on top, at absolute timeline times
      { "id": "o1", "type": "text", "text": "...", "start": 3, "end": 6, "position": "center|top|bottom|top-left|top-right|bottom-left|bottom-right", "size": 0.07, "box": false },
      { "id": "o2", "type": "lowerthird", "text": "Name", "sub": "Role", "start": 5, "end": 10 },
      { "id": "o3", "type": "subscribe", "start": 60, "end": 65 },
      { "id": "o4", "type": "image", "src": "...png", "start": 8, "end": 12, "position": "top-right", "size": 0.25 }
    ],
    "music": [ { "id": "m1", "src": "assets\\music\\x.mp3", "start": 0, "in": 0, "volume": 0.35, "fadeIn": 1, "fadeOut": 3, "duck": true } ],
    "voice": [ { "id": "v1", "src": "assets\\voiceover\\take1.webm", "start": 0, "volume": 1 } ]
  },
  "captions": { "enabled": true, "mode": "sidecar|burned" },
  "fundraiser": { "enabled": true, "title": "...", "note": "...", "url": "https://...", "showQr": true, "placement": "end|overlay", "at": 0, "duration": 8 }
}
```
Music is ducked automatically under speech (clip audio + voiceover).
