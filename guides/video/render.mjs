// Run from the repository root. Renders P3 Code's 6-chapter 1080p film locally.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const require = NodeModule.createRequire(NodePath.resolve("guides/package.json"));
const { createCanvas, loadImage, GlobalFonts } = require("@napi-rs/canvas");

const read = (p) => JSON.parse(NodeFS.readFileSync("guides/" + p, "utf8"));
const { meta, lessons } = read("src/lessons.json");
const proof = read("fixtures/proof.json");
const [product, slug, , , mint, mid, night, gold, source] = meta;

const mode = process.argv[2] || "proof";
const scale = mode === "draft" ? 1 / 3 : 1;
const fps = mode === "draft" ? 12 : 24;
const width = Math.round(1920 * scale);
const height = Math.round(1080 * scale);

const videoDir = "guides/video/";
const outDir = "guides/video/out/";
const tempDir = "evals/results/qa/";
NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.mkdirSync(tempDir, { recursive: true });

for (const f of ["Sans", "Mono"]) {
  if (!GlobalFonts.registerFromPath("guides/assets/" + f + ".ttf", "Field" + f)) {
    throw Error("Failed to register font " + f);
  }
}
for (const p of Object.values(proof)) {
  if (p.image) p.picture = await loadImage("guides/assets/" + p.image);
}

// Extract real PCM envelope from the music track for an authentic audio-reactive waveform.
const SCORE_PATH = videoDir + "score.m4a";
const SAMPLE_RATE = 4800;
const BARS = 54;
const audioPcm = (() => {
  if (!NodeFS.existsSync(SCORE_PATH)) return null;
  const buf = NodeChildProcess.execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", SCORE_PATH, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
  const binsPerSec = 24;
  const step = Math.floor(SAMPLE_RATE / binsPerSec);
  const totalBins = Math.ceil(samples.length / step);
  const rms = new Float32Array(totalBins);
  let peak = 1e-6;
  for (let b = 0; b < totalBins; b++) {
    let sumSq = 0;
    const start = b * step;
    const end = Math.min(samples.length, start + step);
    for (let k = start; k < end; k++) {
      const v = samples[k] / 32768;
      sumSq += v * v;
    }
    const level = Math.sqrt(sumSq / Math.max(1, end - start));
    rms[b] = level;
    if (level > peak) peak = level;
  }
  for (let b = 0; b < totalBins; b++) rms[b] = Math.min(1, (rms[b] / peak) * 1.15);
  return { rms, binsPerSec };
})();

const canvas = createCanvas(width, height);
const c = canvas.getContext("2d");
c.scale(scale, scale);

const { cos, PI } = Math;
const twopi = 2 * PI;
const clip = (v) => Math.max(0, Math.min(1, v));
const ease = (v) => 1 - (1 - clip(v)) ** 4;
const smooth = (v) => clip(v) ** 2 * (3 - 2 * clip(v));
const num = (n) => String(n).padStart(2, "0");

function rect(x, y, w, h, color, r = 0) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fillStyle = color;
  c.fill();
}

function word(text, x, y, size, color = "#ffffff", face = "Sans", max = 1700) {
  c.font = size + "px Field" + face;
  if (c.measureText(text).width > max) {
    c.font = (size * max) / c.measureText(text).width + "px Field" + face;
  }
  c.fillStyle = color;
  c.fillText(text, x, y);
}

function wrap(text, size, w, face = "Sans") {
  c.font = size + "px Field" + face;
  const rows = [];
  let line = "";
  for (const token of text.split(" ")) {
    if (c.measureText((line + " " + token).trim()).width > w) {
      if (line) rows.push(line);
      line = "";
    }
    for (const letter of (line ? " " : "") + token) {
      if (c.measureText(line + letter).width > w) {
        rows.push(line);
        line = "";
      }
      line += letter;
    }
  }
  if (line) rows.push(line);
  return rows;
}

function circle(x, y, r, fill) {
  c.beginPath();
  c.arc(x, y, r, 0, twopi);
  c.fillStyle = fill;
  c.fill();
}

function line(x, y, X, Y, color, w) {
  c.strokeStyle = color;
  c.lineWidth = w;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(X, Y);
  c.stroke();
}

function stroke(color, w) {
  c.strokeStyle = color;
  c.lineWidth = w;
  c.stroke();
}

// Layered geometric boundary motif unique to P3 Code.
function art(index, time) {
  const v = index * 0.61 + time * 0.26;
  c.save();
  c.translate(1400, 523);
  const glow = c.createRadialGradient(0, 0, 30, 0, 0, 635);
  glow.addColorStop(0, mid);
  glow.addColorStop(1, night);
  rect(-660, -550, 1320, 1140, glow);
  c.transform(1, -0.31, 0.42, 0.82, 0, 0);
  for (let i = 0; i < 25; i++) {
    const t = i / 24;
    c.beginPath();
    c.roundRect(-325 + t * 208 + 22 * cos(v + 2 * t), -395 + t * 366, 470, 432, 76);
    c.fillStyle = night + "45";
    c.fill();
    stroke(t < 0.5 ? gold : mint, i % 6 === 0 ? 5 : 1.6);
  }
  for (let i = 0; i < 3; i++) rect(13 + i * 51, 95, 28, 125, mint, 14);
  c.restore();
}

function headline(text, x, y, size, w, color, t) {
  const rows = wrap(text, size, w);
  for (const [m, row] of rows.entries()) {
    const v = ease((t - m * 0.042) / 0.54);
    c.save();
    c.globalAlpha *= 0.22 + v * 0.78;
    word(row, x, y + size * 1.09 * m + 32 * (1 - v), size, color, "Sans", w);
    c.restore();
  }
  return rows.length;
}

function topper(j, lesson) {
  word(product, 100, 102, 39, mint);
  word(
    "FIELD GUIDE     /     " + num(j + 1) + "    " + lesson[1].toUpperCase(),
    100,
    172,
    25,
    "#d2d6e4",
    "Mono",
    1250,
  );
  word(source.toUpperCase(), 1435, 100, 24, "#edecef", "Mono", 395);
  line(100, 209, 1820, 209, "#ffffff38", 2);
}

function cover(j, time) {
  const chapter = lessons[j];
  rect(0, 0, 1920, 1080, night);
  art(j, time);
  const grad = c.createLinearGradient(800, 0, 1110, 0);
  grad.addColorStop(0, night);
  grad.addColorStop(1, night + "00");
  rect(720, 0, 400, 1080, grad);
  word(product, 106, 130, 50, mint);
  word("CHAPTER    " + num(j + 1) + "    /    06", 110, 320, 32, gold, "Mono");
  const n = headline(chapter[1], 102, 475, 100, 895, "#ffffff", time + 0.17);
  rect(110, 475 + 114 * (n - 1) + 79, 120 * ease((time + 0.15) * 2), 9, mint, 5);
  word(source.toUpperCase(), 110, 960, 30, mint, "Mono");
}

// Fit the entire focused callout capture inside the stage with zero edge clipping.
function drawCapture(p, x, y, w, h, settle) {
  const im = p.picture;
  rect(x, y, w, h, "#0b0d12");
  const pad = 28;
  const maxW = w - pad * 2;
  const maxH = h - pad * 2;
  const baseScale = Math.min(maxW / im.width, maxH / im.height);
  const zoom = 0.96 + 0.04 * smooth(settle);
  const dw = im.width * baseScale * zoom;
  const dh = im.height * baseScale * zoom;
  const dx = x + (w - dw) / 2;
  const dy = y + (h - dh) / 2;
  c.drawImage(im, 0, 0, im.width, im.height, dx, dy, dw, dh);
}

function transcript(p, t) {
  const top = p.top;
  const s = top.length > 45 ? 44 : 54;
  const heading = wrap(top, s, 873);
  const rows = [];
  for (let i = 0; i < p.lines.length; i++) {
    const field = p.lines[i];
    for (const part of wrap(field, 33, 887, "Mono")) rows.push([part, i]);
  }
  const pitch = rows.length > 6 ? 39 : 49;
  const h = heading.length * s * 1.16 + rows.length * pitch + 80;
  const y = 621 - h * 0.5;
  word(p.tag.toUpperCase(), 868, 329, 25, gold, "Mono", 850);
  heading.forEach((v, i) =>
    word(
      v.slice(0, Math.ceil(v.length * ease((t + 0.08 - i * 0.09) / 0.96))),
      866,
      y + 53 + i * s * 1.16,
      s,
      "white",
      "Sans",
      878,
    ),
  );
  const start = y + heading.length * s * 1.16 + 48;
  line(869, start - 11, 1740, start - 11, "#ffffff45", 1.5);
  for (const [i, [v, m]] of rows.entries()) {
    const pulse = ease((t - 0.2 - i * 0.14) / 0.46);
    c.save();
    c.globalAlpha *= pulse;
    if (m === p.mark) rect(868, start + 13 + i * pitch, 6, 34, mint, 3);
    word(
      v,
      893 + 34 * (1 - pulse),
      start + 41 + i * pitch,
      33,
      m === p.mark ? mint : "#dce1e6",
      "Mono",
      868,
    );
    c.restore();
  }
  if (start + rows.length * pitch > 918 || y < 303) {
    throw Error("Transcript overflow " + JSON.stringify(p));
  }
}

function drawAudioWaveform(globalSeconds, stepT) {
  if (!audioPcm) return;
  c.save();
  c.translate(105, 898);
  const centerBin = Math.floor(globalSeconds * audioPcm.binsPerSec);
  const half = Math.floor(BARS / 2);
  for (let a = 0; a < BARS; a++) {
    const u = a / (BARS - 1);
    const bin = Math.max(0, Math.min(audioPcm.rms.length - 1, centerBin - half + a));
    const energy = audioPcm.rms[bin];
    const windowShape = Math.sin(u * PI) ** 1.3;
    const ext = 3 + windowShape * energy * 34;
    line(10 * a, -ext, 10 * a, ext, u < clip(stepT / 5.5) ? mint : mint + "48", 3);
  }
  c.restore();
}

function scene(j, i, t, globalSeconds) {
  const lesson = lessons[j];
  const step = lesson[7][i];
  const p = proof[step[3]];
  const enter = ease(t / 0.65);

  rect(0, 0, 1920, 1080, night);
  const light = c.createRadialGradient(1375, 400, 10, 1375, 400, 1200);
  light.addColorStop(0, mid);
  light.addColorStop(1, night);
  rect(0, 0, 1920, 1080, light);
  topper(j, lesson);

  for (let n = 0; n < 3; n++) {
    circle(124 + n * 65, 313, 20, n === i ? mint : "#ffffff20");
    word(String(n + 1), 117 + n * 65, 322, 23, n === i ? night : "#eef1f5", "Mono");
  }

  const count = headline(step[0], 97, 445, 73, 633, "#fff", t);
  const bottom = 445 + (count - 1) * 80;
  const rows = wrap(step[1], 42, 604);
  if (bottom + 98 + (rows.length - 1) * 56 > 929) throw Error("Caption overflow " + step[0]);
  for (const [k, row] of rows.entries()) {
    word(row, 103, bottom + 98 + (1 - enter) * 30 + k * 56, 42, mint);
  }

  c.save();
  c.translate((1 - enter) * 58, 0);
  rect(789, 263, 1034, 674, mint + "48", 35);
  rect(791, 265, 1030, 670, "#101319", 33);
  if (p.picture) {
    c.beginPath();
    c.roundRect(802, 276, 1008, 648, 25);
    c.clip();
    drawCapture(p, 802, 276, 1008, 648, (t - 0.12) / 1.45);
  } else {
    transcript(p, t);
  }
  c.restore();

  if (bottom + 98 + (rows.length - 1) * 56 < 824) {
    drawAudioWaveform(globalSeconds, t);
  }

  if (p.picture) {
    const move = ease((t - 0.13) / 1.5);
    const w = 74 + 66 * move;
    for (const a of [-1, 1]) {
      const x = a < 0 ? 787 : 1825;
      const y = a < 0 ? 261 : 939;
      line(x, y, x - a * w, y, mint, 5);
      line(x, y, x, y - a * 46, mint, 5);
    }
  }
}

function frame(s) {
  const j = Math.min(5, Math.floor(s / 18));
  const local = s - j * 18;
  const i = Math.floor(local / 6);
  const t = local - i * 6;
  const delay = i === 0 ? 1.65 : 0;

  if (t >= delay) scene(j, i, t - delay, s);
  else cover(j, t);

  if (i === 0 && t >= delay && t < delay + 0.55) {
    c.save();
    c.beginPath();
    c.rect(0, 0, 1920 * (1 - smooth((t - delay) / 0.55)), 1080);
    c.clip();
    cover(j, t);
    c.restore();
  }
  if (i !== 0 && t < 0.43) {
    const x = 1920 * smooth(t / 0.43);
    c.save();
    c.beginPath();
    c.rect(x, 0, 1920 - x, 1080);
    c.clip();
    scene(j, i - 1, 6 + t, s);
    c.restore();
    rect(x, 0, 7, 1080, mint);
  }
  for (let k = 0; k < 6; k++) {
    rect(105 + k * 289, 1011, 269, 6, "#ffffff30", 3);
    const progress = clip((s - k * 18) / 18);
    if (progress) rect(105 + k * 289, 1011, 269 * progress, 6, mint, 3);
  }
  if (s > 107.42) rect(0, 0, 1920, 1080, "rgba(0,0,0," + smooth((s - 107.42) / 0.58) + ")");
}

function jpg(dest, quality = 86) {
  NodeFS.writeFileSync(dest, canvas.toBuffer("image/jpeg", quality));
}

if (mode === "proof") {
  for (let j = 0; j < 6; j++) {
    rect(0, 0, 1920, 1080, night);
    art(j, 1.2);
    const card = createCanvas(640, 640);
    card.getContext("2d").drawImage(canvas, 910, 32, 980, 980, 0, 0, 640, 640);
    NodeFS.writeFileSync(videoDir + lessons[j][0] + "-art.jpg", card.toBuffer("image/jpeg", 84));
    cover(j, 1.2);
    jpg(videoDir + lessons[j][0] + ".jpg", 84);
    for (let i = 0; i < 3; i++) {
      frame(j * 18 + i * 6 + 4.5);
      jpg(tempDir + "frame-" + num(3 * j + i) + ".jpg", 90);
    }
  }
  console.log("Generated 6 chapter posters, 6 card art thumbnails, and 18 proof stills.");
} else {
  const movie = mode === "draft" ? tempDir + "draft.mp4" : outDir + slug + ".mp4";
  const metaFile = tempDir + "chapters.ffmeta";
  NodeFS.writeFileSync(
    metaFile,
    ";FFMETADATA1\n" +
      lessons
        .map(
          (l, j) =>
            "[CHAPTER]\nTIMEBASE=1/1000\nSTART=" +
            18000 * j +
            "\nEND=" +
            18000 * (j + 1) +
            "\ntitle=" +
            l[1] +
            "\n",
        )
        .join(""),
  );
  const proc = NodeChildProcess.spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "rawvideo",
      "-pixel_format",
      "rgba",
      "-video_size",
      width + "x" + height,
      "-framerate",
      String(fps),
      "-i",
      "-",
      "-i",
      SCORE_PATH,
      "-f",
      "ffmetadata",
      "-i",
      metaFile,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map_chapters",
      "2",
      "-c:v",
      "libx264",
      "-threads",
      "4",
      "-crf",
      mode === "draft" ? "25" : "17",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "veryfast",
      "-g",
      String(2 * fps),
      "-force_key_frames",
      "expr:gte(t,n_forced*6)",
      "-movflags",
      "+faststart",
      "-c:a",
      "copy",
      movie,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const done = NodeEvents.once(proc, "exit");
  for (let f = 0; f < 108 * fps; f++) {
    frame(f / fps);
    if (!proc.stdin.write(canvas.data())) await NodeEvents.once(proc.stdin, "drain");
  }
  proc.stdin.end();
  const [code] = await done;
  if (code !== 0) throw Error("Encoder failed " + code);
  console.log(movie, 108 * fps, "frames");
}
