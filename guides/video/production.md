# P3 Code · Production notes

## Brief and delivery

Choose a trusted provider, recover a thread, and verify when a switch would change who can read it. The intended viewer is using P3 Code for the first time. Watch a short task, follow each step, then check the decision at the end of the page.

[Full film](out/p3code.mp4) · [Six task films](../index.html#chapters) · [Shot list](shots.md) · [Print edition](../p3code.pdf)

The master has 2,592 frames at 24 fps in a 1920 × 1080 frame. It runs 108 seconds. Six 18-second chapters each contain three 144-frame shots. The first shot introduces the goal, the second isolates the action, and the third shows what to verify. Wipes and title reveals happen within those ranges. Each chapter opens with P3 Code's layered boundary line art, then a focused callout capture or a highlighted search excerpt directs attention to the exact control without edge clipping. The progress line, teaching text, and audio-reactive waveform sit inside the central 90 percent of the frame.

## Evidence and sound

The 15 step captures in `guides/assets/` are focused callout crops generated deterministically by [fixture reset](../fixtures/reset.mjs) from real workspace screenshots in `docs/p3code/` so every step shows the exact setting or control it describes, with zero stale version rows or repeated full-window thumbnails. The 3 search excerpts come from running `evals/thread-search/run.ts` in an isolated temp directory on the synthetic `mention-of-a-project` case.

[Lessons and captions](../src/lessons.json) drive the HTML, print, Markdown, and film editions from one source of truth.

The instrumental score is a 48 kHz stereo AAC mix (`score.m4a`, gitignored; supply locally when rebuilding). The waveform bars in `render.mjs` are sampled directly from the score's decoded PCM RMS envelope via `ffmpeg`. No narration or synthesized speech is used; all guidance appears visually. Local typefaces are Manrope and IBM Plex Mono; OFL licenses sit in `guides/assets/`.

## Rebuild

Run from the repository root with Node 24+, FFmpeg/FFprobe (H.264 + AAC), `pdfinfo`/`pdftoppm`, and Ardia on macOS. Guide-only build/QA dependencies live cleanly in `guides/package.json` (`guides/node_modules/` is gitignored).

```sh
(
set -e
export CHROME_BIN="$HOME/.local/bin/ardia-automation"
pnpm --dir guides install --no-lockfile
node guides/fixtures/reset.mjs
node guides/src/site.mjs
node guides/video/render.mjs proof
node guides/video/render.mjs master
node guides/video/chapters.mjs
node guides/qa.mjs --print
)
```

Rendered heavy media (`guides/video/out/`, `guides/video/*.mp4`, `guides/video/*.m4a`, `guides/*.pdf`) are gitignored so repository history stays lean (<5 MB tracked under `guides/`).
