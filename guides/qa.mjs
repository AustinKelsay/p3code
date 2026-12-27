import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const out = NodePath.resolve("evals/results/qa");
NodeFS.mkdirSync(out, { recursive: true });

const executablePath = process.env.CHROME_BIN;
NodeAssert.ok(
  executablePath && NodePath.basename(executablePath) === "ardia-automation",
  "Set CHROME_BIN to the Ardia automation launcher",
);

const require = NodeModule.createRequire(NodePath.resolve("guides/package.json"));
const { chromium } = require("playwright-core");

const {
  meta: [, slug],
  lessons,
} = JSON.parse(NodeFS.readFileSync("guides/src/lessons.json", "utf8"));

// 1. Static hygiene gate: zero PII, zero local /Users/ paths, zero stale 0.1.13 or NOSTR_JSON_ONLY.
const textFiles = [
  "guides/index.html",
  "guides/start.html",
  "guides/print.html",
  "guides/README.md",
  "guides/START.md",
  "guides/src/lessons.json",
  "guides/fixtures/proof.json",
  "guides/fixtures/reset.mjs",
  "guides/video/production.md",
  "guides/video/shots.md",
  ...lessons.map(([k]) => `guides/${k}.html`),
];
for (const file of textFiles) {
  const body = NodeFS.readFileSync(file, "utf8");
  NodeAssert.ok(!/\/Users\/|\/home\/[a-z]/i.test(body), `Local user path leaked in ${file}`);
  NodeAssert.ok(!body.includes("NOSTR_JSON_ONLY"), `Stale NOSTR_JSON_ONLY found in ${file}`);
  NodeAssert.ok(!body.includes("0.1.13"), `Stale 0.1.13 version found in ${file}`);
}

// Verify all 18 steps use distinct visuals (no repeated thumbnails).
const stepSources = lessons.flatMap(([, , , , , , , steps]) => steps.map((s) => s[3]));
NodeAssert.equal(stepSources.length, 18, "Expected 18 steps across 6 chapters");
NodeAssert.equal(
  new Set(stepSources).size,
  18,
  "Every step across all 6 chapters must use a distinct capture or excerpt",
);

// 2. Video decode + silence gate on rendered 1080p film.
const masterVideo = NodePath.resolve(`guides/video/out/${slug}.mp4`);
NodeAssert.ok(NodeFS.existsSync(masterVideo), `Missing rendered master video: ${masterVideo}`);
NodeChildProcess.execFileSync("ffmpeg", [
  "-v",
  "error",
  "-xerror",
  "-i",
  masterVideo,
  "-map",
  "0:v",
  "-map",
  "0:a",
  "-f",
  "null",
  "-",
]);
const silenceProbe = NodeChildProcess.spawnSync(
  "ffmpeg",
  ["-i", masterVideo, "-af", "silencedetect=noise=-40dB:d=1.5", "-f", "null", "-"],
  { encoding: "utf8" },
);
NodeAssert.equal(silenceProbe.status, 0, "ffmpeg silencedetect failed");
const silenceHits = (silenceProbe.stderr || "")
  .split("\n")
  .filter((line) => line.includes("silence_start"));
NodeAssert.deepEqual(silenceHits, [], `Unexpected silence gaps in ${masterVideo}: ${silenceHits}`);
console.log("PASS media decode + silencedetect + static PII/distinct-step checks");

// 3. Browser QA in Ardia (disposable profile, offline mode).
const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p3code-guides-ardia-"));
try {
  NodeFS.writeFileSync(
    NodePath.join(profile, "onboarding.json"),
    JSON.stringify({ version: 1, completedAt: Date.now() }),
  );
  const proc = NodeChildProcess.spawn(
    executablePath,
    ["--user-data-dir=" + profile, "--remote-debugging-port=0", "--no-first-run", "--disable-gpu"],
    {
      env: { ...process.env, ARDIA_DATA_DIR: profile, ARDIA_BACKGROUND: "1" },
      stdio: "ignore",
    },
  );
  await NodeEvents.once(proc, "spawn");
  try {
    const portFile = NodePath.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 150 && !NodeFS.existsSync(portFile) && proc.exitCode === null; i++) {
      await NodeTimersPromises.setTimeout(100);
    }
    const [port, endpoint] = NodeFS.readFileSync(portFile, "utf8").split("\n");
    const browser = await chromium.connectOverCDP("ws://127.0.0.1:" + port + endpoint);
    const context = browser.contexts()[0];
    await context.setOffline(true);
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("requestfailed", (req) => {
      if (req.failure()?.errorText !== "net::ERR_ABORTED") errors.push(req.url());
    });

    async function visit(name) {
      await page.goto(NodeURL.pathToFileURL(NodePath.resolve("guides/" + name + ".html")).href);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(Array.from(document.images, (i) => i.decode()));
      });
      NodeAssert.ok(
        await page.evaluate(() => Array.from(document.images).every((i) => i.naturalWidth > 0)),
        `Broken image on ${name}`,
      );
      NodeAssert.ok(
        await page.evaluate(() => [...document.fonts].every((f) => f.status === "loaded")),
        `Font failed to load on ${name}`,
      );
    }

    // Check print layout: containment + sibling-to-sibling overlap across all 6 pages.
    await page.setViewportSize({ width: 1100, height: 1460 });
    await visit("print");
    const printIssues = await page.evaluate(() => {
      const issues = [];
      const overlaps = (a, b) =>
        a.right > b.left + 1 &&
        b.right > a.left + 1 &&
        a.bottom > b.top + 1 &&
        b.bottom > a.top + 1;

      for (const part of document.querySelectorAll(
        "article,article .step,article .answer,article .pagehead,article .rows",
      )) {
        const r = part.getBoundingClientRect();
        const children = Array.from(part.children);
        for (const node of children) {
          const a = node.getBoundingClientRect();
          if (
            a.top < r.top - 1 ||
            a.bottom > r.bottom + 1 ||
            node.scrollHeight > node.clientHeight + 1 ||
            node.scrollWidth > node.clientWidth + 1
          ) {
            issues.push([
              "containment",
              part.className || part.tagName,
              node.innerText.slice(0, 50),
              node.scrollHeight - node.clientHeight,
            ]);
          }
        }
        for (let i = 0; i < children.length; i++) {
          const a = children[i].getBoundingClientRect();
          for (let j = i + 1; j < children.length; j++) {
            const b = children[j].getBoundingClientRect();
            if (overlaps(a, b)) {
              issues.push([
                "sibling-overlap",
                part.className || part.tagName,
                children[i].tagName,
                children[j].tagName,
              ]);
            }
          }
        }
      }
      return issues;
    });
    NodeAssert.deepEqual(printIssues, [], `Print geometric issues: ${JSON.stringify(printIssues)}`);

    const pdfPath = NodePath.resolve(`guides/${slug}.pdf`);
    if (process.argv.includes("--print")) {
      await page.pdf({
        path: pdfPath,
        preferCSSPageSize: true,
        printBackground: true,
        tagged: true,
      });
    }
    NodeAssert.ok(NodeFS.existsSync(pdfPath), `Missing PDF: ${pdfPath}`);
    const pdfInfoOut = NodeChildProcess.execFileSync("pdfinfo", [pdfPath], { encoding: "utf8" });
    const pagesMatch = /Pages:\s+(\d+)/.exec(pdfInfoOut);
    NodeAssert.equal(Number(pagesMatch?.[1]), 6, `Expected 6 PDF pages, got:\n${pdfInfoOut}`);
    const pdfDir = NodePath.join(out, "pdf-pages");
    NodeFS.rmSync(pdfDir, { recursive: true, force: true });
    NodeFS.mkdirSync(pdfDir, { recursive: true });
    NodeChildProcess.execFileSync("pdftoppm", [
      "-png",
      "-r",
      "110",
      pdfPath,
      NodePath.join(pdfDir, "page"),
    ]);
    const renderedPages = NodeFS.readdirSync(pdfDir).filter((f) => f.endsWith(".png"));
    NodeAssert.equal(renderedPages.length, 6, "Expected 6 rasterized PDF page PNGs");
    console.log("PASS print geometry + pdfinfo (6 pages) + pdftoppm");

    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      for (const lesson of [null, ...lessons]) {
        const key = lesson?.[0] ?? "index";
        await visit(key);
        const links = await page.locator("a").evaluateAll((links) => links.map((a) => a.href));
        for (const link of links) {
          NodeAssert.ok(NodeFS.existsSync(NodeURL.fileURLToPath(link)), `Broken link: ${link}`);
        }
        const video = page.locator("video");
        await video.evaluate((v) => {
          v.muted = true;
          return v.play();
        });
        await page.waitForFunction(() => document.querySelector("video").currentTime > 0.08);
        const [duration, res] = await video.evaluate((v) => {
          v.pause();
          return [v.duration, v.videoWidth];
        });
        NodeAssert.ok(
          Math.abs(duration - (lesson ? 18 : 108)) < 0.1 && res === 1920,
          `Unexpected video metadata on ${key}: duration=${duration}, width=${res}`,
        );
        await video.evaluate((v) => {
          v.currentTime = v.duration - 0.55;
        });
        await page.waitForFunction(() => {
          const v = document.querySelector("video");
          return !v.seeking && v.readyState >= 2;
        });
        await video.evaluate((v) => {
          v.currentTime = 0;
        });

        if (lesson) {
          NodeAssert.equal(await page.locator(".step").count(), 3);
          const proof = JSON.parse(NodeFS.readFileSync("guides/fixtures/proof.json", "utf8"));
          const expected = lesson[7]
            .map((step) => proof[step[3]])
            .filter((sample) => sample.command);
          NodeAssert.deepEqual(
            await page.locator(".command code").allTextContents(),
            expected.map((sample) => sample.command),
          );
          NodeAssert.deepEqual(
            await page.locator(".terminal code").allTextContents(),
            expected.flatMap((sample) => sample.lines),
          );
          const answers = page.locator(".quiz button");
          for (const choice of [1 - lesson[8], lesson[8]]) {
            await answers.nth(choice).click();
            NodeAssert.ok(
              (await page.locator("[role=status]").innerText()).startsWith(
                choice === lesson[8] ? "Correct." : "Try again.",
              ),
            );
          }
        } else {
          NodeAssert.equal(await page.locator(".card").count(), 6);
        }

        // Check sibling-to-sibling non-overlap on header nav, cards, and steps.
        const layoutOverlaps = await page.evaluate(() => {
          const issues = [];
          const overlaps = (a, b) =>
            a.right > b.left + 1 &&
            b.right > a.left + 1 &&
            a.bottom > b.top + 1 &&
            b.bottom > a.top + 1;
          for (const container of document.querySelectorAll(".grid, .actions, .step, .hero")) {
            const kids = Array.from(container.children).filter(
              (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
            );
            for (let i = 0; i < kids.length; i++) {
              const a = kids[i].getBoundingClientRect();
              for (let j = i + 1; j < kids.length; j++) {
                const b = kids[j].getBoundingClientRect();
                if (overlaps(a, b)) {
                  issues.push([container.className, kids[i].tagName, kids[j].tagName]);
                }
              }
            }
          }
          return issues;
        });
        NodeAssert.deepEqual(
          layoutOverlaps,
          [],
          `Sibling overlap on ${key} @ ${width}x${height}: ${JSON.stringify(layoutOverlaps)}`,
        );

        NodeAssert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          `Horizontal overflow on ${key} @ ${width}`,
        );
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({
          fullPage: true,
          path: NodePath.join(out, `${key}-${width}.jpg`),
          quality: 83,
        });
      }

      // Also verify interactive Search Lab (start.html).
      await visit("start");
      const choices = await page.locator(".options button").all();
      NodeAssert.equal(choices.length, 4);
      for (const [i, choice] of choices.entries()) {
        await choice.click();
        NodeAssert.equal(await choice.getAttribute("aria-pressed"), "true");
        NodeAssert.ok(await page.locator(".panel").nth(i).isVisible());
      }
      NodeAssert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        `Horizontal overflow on start @ ${width}`,
      );
      await page.screenshot({
        fullPage: true,
        path: NodePath.join(out, `start-${width}.jpg`),
        quality: 83,
      });

      console.log(`PASS ${width}x${height} (index, 6 chapters, start lab, video, quizzes, layout)`);
    }

    NodeAssert.deepEqual(errors, [], `Browser errors: ${JSON.stringify(errors)}`);
  } finally {
    if (proc.exitCode === null && proc.kill()) await NodeEvents.once(proc, "exit");
  }
} finally {
  NodeFS.rmSync(profile, { recursive: true, force: true });
}
