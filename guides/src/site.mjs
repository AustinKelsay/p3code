import * as NodeFS from "node:fs";

const read = (f) => JSON.parse(NodeFS.readFileSync("guides/" + f, "utf8"));
const write = (file, data) => NodeFS.writeFileSync("guides/" + file, data.trim() + "\n");
const { meta, lessons, prep } = read("src/lessons.json");
const proof = read("fixtures/proof.json");
const [name, slug, hero, summary, accent, mid, dark, gold, source, practice] = meta;

const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const num = (i) => String(i + 1).padStart(2, "0");
const sample = (s) => proof[s[3]];
const title = (s) => '<span class="label">' + esc(s) + "</span>";
const anchor = (url, label, cls = "") =>
  '<a class="' + cls + '" href="' + url + '">' + esc(label) + "</a>";

const pdf = anchor(slug + ".pdf", "PDF ↗");
const lab = anchor("start.html", practice + " ↗");
const top =
  "<header>" +
  anchor("index.html", name, "brand") +
  "<nav>" +
  anchor("index.html#chapters", "Chapters") +
  lab +
  pdf +
  "</nav></header>";
const bottom =
  "<footer>" +
  anchor("index.html", name + " / Field guide") +
  anchor("README.md", "Text edition") +
  anchor("../evals/report.md", "Eval report") +
  anchor("start.html", practice + " ↗") +
  "</footer>";

const doc = (heading, body) =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
  esc(heading) +
  " · " +
  esc(name) +
  '</title><link rel="stylesheet" href="src/guide.css"><style>:root{--ink:' +
  dark +
  ";--deep:" +
  mid +
  ";--accent:" +
  accent +
  ";--warm:" +
  gold +
  '}</style><script src="src/guide.js" defer></script></head><body>' +
  body +
  "</body></html>";

function intro(heading, desc, j) {
  const full = j === undefined;
  const key = full ? slug : lessons[j][0];
  const poster = lessons[j ?? 0][0];
  const film = "video/out/" + key + ".mp4";
  return (
    '<section class="hero"><div>' +
    title(full ? source + "   /   Field guide" : source + "   /   " + num(j) + " of 06") +
    "<h1>" +
    esc(heading) +
    "</h1><p>" +
    esc(desc) +
    '</p><div class="actions">' +
    anchor(
      full ? lessons[0][0] + ".html" : "#steps",
      full ? "Start here  →" : "Follow the steps  ↓",
      "solid",
    ) +
    anchor(film, "Open film ↗") +
    '</div></div><figure><video controls playsinline preload="metadata" aria-label="' +
    esc(heading) +
    '" poster="video/' +
    poster +
    '.jpg" src="' +
    film +
    '"></video><figcaption>' +
    title(full ? "Complete film   /   01:48" : "Task film   /   00:18") +
    "<span>Music only · All steps on screen</span></figcaption></figure></section>"
  );
}

function still(s) {
  const p = sample(s);
  if (p.image) {
    return (
      '<a class="capture" href="assets/' +
      p.image +
      '"><img src="assets/' +
      p.image +
      '" alt="' +
      esc(s[0] + ". " + s[1]) +
      '"></a>'
    );
  }
  return (
    '<div class="terminal">' +
    title(p.tag) +
    "<strong>" +
    esc(p.top) +
    "</strong>" +
    p.lines
      .map(
        (x, i) =>
          '<pre><code class="' + (i === p.mark ? "mark" : "") + '">' + esc(x) + "</code></pre>",
      )
      .join("") +
    "</div>"
  );
}

function step(s, i, print = false) {
  const p = sample(s);
  const cmd = p.command
    ? '<div class="command"><pre><code>' +
      esc(p.command) +
      "</code></pre>" +
      (print ? "" : '<button type="button">Copy command</button>') +
      "</div>"
    : "";
  return (
    '<section class="step"><div>' +
    title("Step " + num(i)) +
    "<h3>" +
    esc(s[0]) +
    "</h3><p>" +
    esc(s[2]) +
    "</p>" +
    cmd +
    "</div><figure>" +
    still(s) +
    (print
      ? ""
      : "<figcaption>" +
        esc(s[1]) +
        (p.image ? " · Open image to enlarge" : "") +
        "</figcaption>") +
    "</figure></section>"
  );
}

const how = "<aside>" + title("Before you begin") + "<p>" + esc(prep) + "</p>" + lab + "</aside>";
const cards = lessons
  .map(
    ([key, h, d], j) =>
      '<a class="card" href="' +
      key +
      '.html"><div class="art" style="background-image:url(video/' +
      key +
      '-art.jpg)"></div><div>' +
      title("Chapter " + num(j) + "    /    18 s") +
      "<h3>" +
      esc(h) +
      " ↗</h3><p>" +
      esc(d) +
      "</p></div></a>",
  )
  .join("");

write(
  "index.html",
  doc(
    "Field guide",
    top +
      '<main id="collection">' +
      intro(hero, summary) +
      '<section id="chapters"><h2>Choose a task</h2><div class="grid">' +
      cards +
      "</div></section>" +
      how +
      "</main>" +
      bottom,
  ),
);

let print = "";
let md =
  "# " +
  name +
  " · " +
  hero +
  "\n\n" +
  summary +
  "\n\n[Visual guide](index.html) · [Complete film](video/out/" +
  slug +
  ".mp4) · [PDF](" +
  slug +
  ".pdf) · [" +
  practice +
  "](start.html) · [Eval report](../evals/report.md)\n\n" +
  prep +
  "\n\n" +
  lessons.map(([key, h], i) => num(i) + " [" + h + "](" + key + ".html)").join("\n\n") +
  "\n";
let shots = "";

for (const [j, [key, h, d, q, a, b, why, steps, right]] of lessons.entries()) {
  const quiz =
    '<section class="quiz" data-right="' +
    right +
    '" data-answer="' +
    esc(why) +
    '">' +
    title("Quick check") +
    "<h2>" +
    esc(q) +
    '</h2><div class="actions">' +
    [a, b]
      .map((label) => '<button aria-pressed="false" type="button">' + esc(label) + "</button>")
      .join("") +
    '</div><p role="status" aria-live="polite"></p><noscript>' +
    esc([a, b][right] + ". " + why) +
    "</noscript></section>";
  const prev = j
    ? anchor(lessons[j - 1][0] + ".html", "← " + lessons[j - 1][1])
    : anchor("index.html", "← All chapters");
  const next =
    j < lessons.length - 1
      ? anchor(lessons[j + 1][0] + ".html", lessons[j + 1][1] + " →")
      : anchor("start.html", practice + " →");

  write(
    key + ".html",
    doc(
      h,
      top +
        "<main>" +
        intro(h, d, j) +
        '<div id="steps">' +
        how +
        steps.map((s, i) => step(s, i)).join("") +
        "</div>" +
        quiz +
        '<nav class="pager">' +
        prev +
        next +
        "</nav></main>" +
        bottom,
    ),
  );

  print +=
    '<article><div class="pagehead">' +
    title(name + "   /   " + source) +
    title(num(j) + "   /   06") +
    "</div><h2>" +
    esc(h) +
    "</h2><p>" +
    esc(d) +
    '</p><div class="rows">' +
    steps.map((s, i) => step(s, i, true)).join("") +
    '</div><div class="answer"><strong>' +
    esc(q) +
    "</strong><p>" +
    esc([a, b][right] + ". " + why) +
    "</p></div></article>";

  md +=
    "\n## " +
    num(j) +
    " · " +
    h +
    "\n\n" +
    d +
    "\n\n[Watch this task](video/out/" +
    key +
    ".mp4)\n";
  for (const [i, s] of steps.entries()) {
    const p = sample(s);
    const tick = "`".repeat(3);
    md +=
      "\n### " +
      (i + 1) +
      ". " +
      s[0] +
      "\n\n" +
      s[2] +
      "\n\n" +
      (p.image
        ? "![" + s[1] + "](assets/" + p.image + ")"
        : tick +
          "sh\n" +
          p.command +
          "\n" +
          tick +
          "\n\nSelected output · " +
          p.tag +
          "\n\n" +
          tick +
          "text\n" +
          [p.top, ...p.lines].join("\n") +
          "\n" +
          tick) +
      "\n";
    const f = (j * 3 + i) * 144;
    shots += "| " + f + "–" + (f + 144) + " | " + h + " | " + s[0] + " | " + s[3] + " |\n";
  }
  md += "\n**" + q + "** " + [a, b][right] + ". " + why + "\n";
}

write("print.html", doc("Print edition", '<main class="paper">' + print + "</main>"));
write(
  "README.md",
  md + "\n[Practice with the sample](START.md) · [Sources and reproduction](video/production.md)",
);
write(
  "video/shots.md",
  "# " +
    name +
    " shot list\n\n24 fps. Ranges include the first frame and exclude the end frame. Each first shot begins with the chapter title. Source keys refer to [the captured examples](../fixtures/proof.json).\n\n| Frames | Chapter | Action | Source |\n| --- | --- | --- | --- |\n" +
    shots,
);
console.log("Built 6-chapter guide HTML, print.html, README.md, and video/shots.md.");
