# Known issues

Bugs and rough edges found while finishing the first real video (Dec 2026). The fixed ones are kept here so they don't come back.

## Open

- **Slideshow pieces are built one at a time.** Talking-head pieces are built in parallel, but `insert()` (photo slideshows) and the memorial card still run one ffmpeg after another. A 43-photo slideshow took about a minute per photo when its cache was cold. They should use the same pool (`runPool`) as the talking pieces.
- **The app's preview can show stale sound and picture.** The preview is a separate 720p file. It isn't rebuilt automatically when the render code changes (new audio mix, frame-exact pieces), so it can differ from a fresh export. Rebuild the preview after updating the app, or show a "preview is out of date" notice when the code version changed.
- **A long-open app window keeps running old code.** A window opened before an update keeps the old build code. It rebuilt a preview with the old jumpy slideshow zoom after the zoom was fixed. Ideas: show a banner when the app's files on disk change, or stamp previews with the app version.
- **Cuts sometimes hold one frame twice.** About 56 of 64 cuts in a 16-minute video repeat a frame once (1/24 s). Sync is fine. Probably the `fps` filter rounding at piece starts. Worth checking with `-ss` on a frame boundary and `fps=...:round=near`.
- **GPU decode is off.** NVDEC (`-hwaccel cuda`) hands back Sony XAVC full-range (yuvj420p, "pc") files as nv12 tagged limited range, so the grade sees different levels. It's turned off. Set `IAPYX_GPU_DECODE=1` to try it after adding an explicit range fix: for example, keep the frames on the GPU and convert with `scale_cuda`, or set `-color_range pc` with a `setrange` / `scale=in_range=pc` before the grade. Check one frame against CPU decode before trusting it.
- **Renders are still slower than the GPU allows.** CPU decode of 4K 10-bit 4:2:2 XAVC plus CPU filters (scale, lut3d, eq) is the bottleneck. With a parallel pool the talking part took a few minutes on a 16+ core PC. The goal is about 5 minutes for a 16-minute 4K video.
- **Background renders use a separate settings folder.** Headless jobs started from a terminal with `IAPYX_USERDATA` see no recent projects. That's harmless now that they have no window, but it's confusing.
- **Automatic camera color matching (`sideMatch`) wasn't liked on real footage.** Histogram matching between two log cameras with different framing changed the side camera's look too much. It's off by default (a button on the Color page). It probably needs to match only skin and neutral areas, or to match after the log conversion.
- **One work file is shared between builds.** The builder writes `.iapyx/work/list.txt` in a shared folder. The build lock prevents two builds of one project, but a per-build temp name would be safer.
- **Exports made before the frame-exact fix have drifting sound.** The sound in those files runs ahead of the picture, up to about 1.6 s by the end of a 16-minute video. The app could detect old exports and offer a re-render.
- **One cache version for every piece kind.** Bumping the talking-piece version (for example to drop bad pieces) is safe, but there's no per-kind versioning. Changing a shared key can re-render slideshows needlessly.
- **Voice compression and music ducking are fixed settings.** The voice compressor turns loud words down about 5 dB (−21 dB threshold, 2.5:1). Music ducking (sidechain, 30 ms attack, 6:1) dips the music about 10 dB when a loud word follows a pause. Both should be adjustable on Layer 1.
- **Timing checks need care.** `ffmpeg -ss` on a file with timestamp gaps lands somewhere other than the decoded sample position. Any automated sync check should decode from the start or use timestamps consistently.
- **No official background render.** Rendering while the app stays usable (a queue, with the app showing progress) would avoid the "keep the app closed" problem.
- **Chapter times are worked out by hand.** There's no built-in chapter export from the transcript and edit yet.

## Fixed (don't reintroduce)

- **The loudness leveler pumped the voice.** Single-pass `loudnorm` in dynamic mode dipped the voice 3–11 dB for up to a second after pauses (108 times in one video). Now the voice gets gentle compression, then one fixed gain measured with `ebur128`, then a peak limiter (PR #8).
- **Sound drifted ahead of the picture.** Each piece's video was rounded to whole frames but its audio wasn't, so the picture fell up to 1.6 s behind by the end. Pieces are now cut on one frame grid per part, with the audio padded to the exact piece length (PR #7). The music bed and the montage song use the rendered talk length (PR #8).
- **The song jumped in level where the montage took over.** The montage song started 3.5 dB louder than the talk's cue. Now it starts at the cue's level and ramps up (PR #9).
- **Two renders of one project crashed each other.** Both wrote the same cached pieces and failed with "file busy", and the app closed. Now `.iapyx/build.lock` refuses a second build, and moves retry on EBUSY/EPERM (PR #5).
- **Background jobs opened a visible window.** It had no projects in it and looked like the real app, and clicking Render there killed the job. Now headless jobs run with no window (PR #6).
- **Renders encoded on the CPU only.** x264 at 4K was slow. NVENC is now used when available (PR #10), and pieces are built in parallel (PR #11).
- **Choppy slideshow zoom.** Whole-pixel zoom stepped. Now it uses sub-pixel `perspective` interpolation at 1.5x, then downscales.
- **Grading log footage.** Sony S-Log3 / S-Gamut3.Cine conversion to Rec.709 is built in (PR #4). Full-range files are read as full range.
