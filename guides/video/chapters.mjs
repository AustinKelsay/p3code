import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const {
  meta: [, slug],
  lessons,
} = JSON.parse(NodeFS.readFileSync("guides/src/lessons.json", "utf8"));
const movie = (name) => "guides/video/out/" + name + ".mp4";

function check(file, frames) {
  const probe = JSON.parse(
    NodeChildProcess.execFileSync(
      "ffprobe",
      ["-v", "error", "-show_streams", "-show_chapters", "-of", "json", file],
      { encoding: "utf8" },
    ),
  );
  const [v, a] = probe.streams;
  if (
    v.width !== 1920 ||
    v.height !== 1080 ||
    v.avg_frame_rate !== "24/1" ||
    +v.nb_frames !== frames ||
    Math.abs(+a.duration - frames / 24) > 0.04 ||
    a.codec_name !== "aac" ||
    v.codec_name !== "h264"
  ) {
    throw Error(file + " streams check failed");
  }
  if (
    frames === 2592 &&
    (probe.chapters.length !== 6 ||
      probe.chapters.some(
        (chapter, i) =>
          chapter.tags.title !== lessons[i][1] || Number(chapter.start_time) !== i * 18,
      ))
  ) {
    throw Error(file + " chapters check failed");
  }
  NodeChildProcess.execFileSync("ffmpeg", [
    "-v",
    "error",
    "-xerror",
    "-i",
    file,
    "-map",
    "0:v",
    "-map",
    "0:a",
    "-f",
    "null",
    "-",
  ]);
  console.log(file, frames, "frames decoded");
}

check(movie(slug), 2592);
for (const [j, [key]] of lessons.entries()) {
  if (!process.argv.includes("--check")) {
    NodeChildProcess.execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-ss",
      String(j * 18),
      "-i",
      movie(slug),
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-map_chapters",
      "-1",
      "-frames:v",
      "432",
      "-t",
      "18",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-af",
      "afade=t=in:d=0.12,afade=t=out:st=17.6:d=0.4",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      movie(key),
    ]);
  }
  check(movie(key), 432);
}
