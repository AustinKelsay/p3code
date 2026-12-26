import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const require = NodeModule.createRequire(NodePath.resolve("guides/package.json"));
const { createCanvas, loadImage } = require("@napi-rs/canvas");

const { lessons } = JSON.parse(NodeFS.readFileSync("guides/src/lessons.json", "utf8"));

// Focused, non-overlapping callout crops from the real P3 Code workspace screenshots.
// Excludes stale version rows and legacy menu items while keeping every word intact.
const CROPS = {
  "provider-endpoint": {
    src: "docs/p3code/settings-providers-privacy.png",
    x: 278,
    y: 42,
    w: 970,
    h: 174,
  },
  "provider-private-toggle": {
    src: "docs/p3code/settings-providers-privacy.png",
    x: 644,
    y: 196,
    w: 590,
    h: 312,
  },
  "provider-text-generators": {
    src: "docs/p3code/settings-providers-privacy.png",
    x: 368,
    y: 788,
    w: 874,
    h: 222,
  },
  "project-sidebar-lock": {
    src: "docs/p3code/project-fencing.png",
    x: 0,
    y: 0,
    w: 220,
    h: 446,
  },
  "project-context-menu": {
    src: "docs/p3code/project-fencing.png",
    x: 236,
    y: 120,
    w: 180,
    h: 122,
  },
  "project-fresh-draft": {
    src: "docs/p3code/fencing-workspace.png",
    x: 0,
    y: 50,
    w: 256,
    h: 244,
  },
  "switch-thread-menu": {
    src: "docs/p3code/fencing-workspace.png",
    x: 92,
    y: 382,
    w: 204,
    h: 266,
  },
  "switch-guard-warning": {
    src: "docs/p3code/fence-guard-dialog.png",
    x: 406,
    y: 300,
    w: 548,
    h: 244,
  },
  "switch-stay-fenced": {
    src: "docs/p3code/fencing-workspace.png",
    x: 296,
    y: 534,
    w: 758,
    h: 286,
  },
  "helpers-threads-nav": {
    src: "docs/p3code/settings-private-text-gen.png",
    x: 24,
    y: 222,
    w: 1216,
    h: 252,
  },
  "helpers-model-rows": {
    src: "docs/p3code/settings-private-text-gen.png",
    x: 365,
    y: 492,
    w: 874,
    h: 268,
  },
  "helpers-private-automatic": {
    src: "docs/p3code/settings-private-text-gen.png",
    x: 370,
    y: 622,
    w: 866,
    h: 132,
  },
  "access-network-only": {
    src: "docs/p3code/settings-private-remote-access.png",
    x: 368,
    y: 220,
    w: 872,
    h: 84,
  },
  "access-relay-disabled": {
    src: "docs/p3code/settings-private-remote-access.png",
    x: 368,
    y: 302,
    w: 872,
    h: 146,
  },
  "access-authorized-clients": {
    src: "docs/p3code/settings-private-remote-access.png",
    x: 368,
    y: 528,
    w: 872,
    h: 162,
  },
};

const PAD = 20;
const results = {};
const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p3code-guide-proof-"));

function exec(bin, args) {
  return NodeChildProcess.execFileSync(bin, args, {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: temporary,
      TMPDIR: temporary,
      LANG: "en_US.UTF-8",
    },
  });
}

try {
  NodeFS.mkdirSync("guides/assets", { recursive: true });
  const imageCache = new Map();
  for (const [name, spec] of Object.entries(CROPS)) {
    let img = imageCache.get(spec.src);
    if (!img) {
      img = await loadImage(spec.src);
      imageCache.set(spec.src, img);
    }
    NodeAssert.ok(
      spec.x >= 0 && spec.y >= 0 && spec.x + spec.w <= img.width && spec.y + spec.h <= img.height,
      `Crop out of bounds for ${name}`,
    );
    const canvas = createCanvas(spec.w + PAD * 2, spec.h + PAD * 2);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0b0d12";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, spec.x, spec.y, spec.w, spec.h, PAD, PAD, spec.w, spec.h);
    ctx.strokeStyle = "rgba(255, 204, 116, 0.28)";
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, canvas.width - 2, canvas.height - 2);
    const file = `${name}.png`;
    NodeFS.writeFileSync(NodePath.join("guides/assets", file), canvas.toBuffer("image/png"));
    results[name] = { image: file, width: canvas.width, height: canvas.height };
  }

  const out = NodePath.join(temporary, "search");
  exec(process.execPath, ["evals/thread-search/run.ts", "--out", out]);
  const searchRows = JSON.parse(NodeFS.readFileSync(NodePath.join(out, "results.json"), "utf8"));
  for (const row of searchRows.filter((r) => r.id === "mention-of-a-project")) {
    NodeAssert.ok(row.passed, `Search fixture failed for ${row.surface}`);
    results[row.surface] = {
      top: "acmelytics",
      tag: row.surface,
      lines: row.rows.slice(0, 3).map((v, i) => String(i + 1).padStart(2, "0") + "  " + v),
      mark: row.row - 1,
      command: "node evals/thread-search/run.ts --out evals/results/search-example",
    };
  }

  const steps = lessons.flatMap((ch) => ch[7]);
  for (const [, , , key] of steps) {
    NodeAssert.ok(results[key], `Missing fixture proof for ${key}`);
  }
  NodeFS.writeFileSync("guides/fixtures/proof.json", JSON.stringify(results, null, 2) + "\n");
  console.log(`Generated ${Object.keys(CROPS).length} focused captures + 4 search surfaces.`);
} finally {
  NodeFS.rmSync(temporary, { recursive: true, force: true });
}
