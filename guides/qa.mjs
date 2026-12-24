import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const out = NodePath.resolve("evals/results/qa");
const executablePath = process.env.CHROME_BIN;
NodeAssert.ok(
  executablePath && NodePath.basename(executablePath) === "ardia-automation",
  "Set CHROME_BIN to the Ardia automation launcher",
);
const { chromium } = NodeModule.createRequire(NodePath.join(out, "package.json"))(
  "playwright-core",
);
const profile = NodeFS.mkdtempSync(NodePath.join(out, "profile-"));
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
    for (let i = 0; i < 150 && !NodeFS.existsSync(portFile) && proc.exitCode === null; i++)
      await NodeTimersPromises.setTimeout(100);
    const [port, endpoint] = NodeFS.readFileSync(portFile, "utf8").split("\n");
    const browser = await chromium.connectOverCDP("ws://127.0.0.1:" + port + endpoint);
    const context = browser.contexts()[0];
    await context.setOffline(true);
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(NodeURL.pathToFileURL(NodePath.resolve("guides/index.html")).href);
      const check = async () =>
        NodeAssert.ok(
          await page.evaluate(async () => {
            await document.fonts.ready;
            await Promise.all(Array.from(document.images, (img) => img.decode()));
            return (
              [...document.images].every((i) => i.naturalWidth > 0) &&
              document.documentElement.scrollWidth <= window.innerWidth
            );
          }),
          "Check image dimensions and horizontal overflow",
        );
      await check();
      await page.screenshot({
        path: NodePath.join(out, width + ".png"),
        fullPage: true,
      });
      for (const link of await page.locator("a").all()) {
        const target = await link.getAttribute("href");
        if (target.startsWith("#")) {
          await link.click();
          NodeAssert.equal(new URL(page.url()).hash, target);
          NodeAssert.equal(await page.locator(target).count(), 1);
        } else NodeAssert.ok(NodeFS.existsSync(NodePath.resolve("guides", target)), target);
      }
      const choices = await page.locator(".options button").all();
      NodeAssert.ok(choices.length > 1);
      for (const [i, choice] of choices.entries()) {
        await choice.click();
        NodeAssert.equal(await choice.getAttribute("aria-pressed"), "true");
        NodeAssert.equal(await page.locator(".panel:visible").count(), 1);
        NodeAssert.ok(await page.locator(".panel").nth(i).isVisible());
        await check();
      }

      NodeAssert.deepEqual(errors, []);
      console.log("PASS", width, height, choices.length, "examples");
    }
  } finally {
    if (proc.exitCode === null && proc.kill()) await NodeEvents.once(proc, "exit");
  }
} finally {
  NodeFS.rmSync(profile, { recursive: true, force: true });
}
