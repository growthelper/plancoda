import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, access } from "node:fs/promises";
import { once } from "node:events";
import { chromium, expect } from "@playwright/test";

const port = 4217;
const baseURL = `http://127.0.0.1:${port}`;
const output = process.env.SCREENSHOT_DIR ?? "docs/screenshots";
const chrome = process.env.CHROME_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = await access(chrome).then(() => chrome, () => undefined);
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
  env: { ...process.env, AI_ENABLED: "false", NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"],
});
let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += chunk; });
server.stderr.on("data", (chunk) => { serverOutput += chunk; });
let browser;
try {
  for (let attempts = 0; attempts < 50; attempts += 1) {
    const status = await fetch(`${baseURL}/api/status`).then((res) => res.json(), () => null);
    if (status?.configured === false) break;
    if (attempts === 49) throw new Error(`Unable to start the local production server. ${serverOutput}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1040 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(baseURL);
  await expect(page).toHaveTitle("Plancoda — Plans that survive change.");
  await expect(page.getByRole("heading", { name: /Plans that survive change/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${output}/01-event-brief.png`, fullPage: true });
  const offline = await page.request.post(`${baseURL}/api/plan`, { data: {} });
  assert.equal(offline.status(), 503);
  const sameOrigin = await page.evaluate(() => fetch("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.status));
  assert.equal(sameOrigin, 503);
  const crossOrigin = await page.request.post(`${baseURL}/api/plan`, { data: {}, headers: { origin: "https://other.example" } });
  assert.equal(crossOrigin.status(), 403);

  await page.getByRole("button", { name: /Explore a sample event/ }).click();
  await expect(page.getByRole("heading", { name: "Northstar Product Summit" }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Decor installation", exact: true }).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Dismiss notice" }).click();
  await page.screenshot({ path: `${output}/02-sample-workspace.png`, fullPage: true });

  const schedule = page.locator(".workspace-main .schedule-analysis");
  await schedule.getByText("Critical path and timing slack").click();
  await expect(schedule.getByText("Fixed at 12:30", { exact: true })).toBeVisible();
  await page.screenshot({ path: `${output}/06-critical-path.png`, fullPage: true });
  await schedule.getByText("Critical path and timing slack").click();
  const simulation = schedule.filter({ hasText: "Simulate an activity delay" });
  await simulation.getByText("Simulate an activity delay").click();
  await simulation.getByLabel("Activity").selectOption("keynote");
  await simulation.getByRole("button", { name: "Run simulation" }).click();
  await expect(simulation.getByRole("status").getByText("Blocked", { exact: true })).toBeVisible();
  await expect(page.locator(".workspace-main").getByRole("row").filter({ hasText: "Opening keynote" })).toContainText("10:45");
  await simulation.getByText("Simulate an activity delay").click();

  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Change budget" }).click();
  await page.getByLabel(/New total budget/).fill("85000");
  await page.getByRole("button", { name: "Compare options" }).click();
  await expect(dialog.getByRole("radio")).toHaveCount(2);
  await dialog.getByRole("radio", { name: /Most budget headroom/ }).check();
  await page.screenshot({ path: `${output}/07-strategy-comparison.png`, fullPage: true });
  await dialog.getByRole("button", { name: "Preview selected" }).click();
  await expect(dialog.getByText("₹72,000", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Discard" }).click();

  await page.getByRole("button", { name: "Change budget" }).click();
  await page.getByLabel(/New total budget/).fill("85000");
  await page.getByRole("button", { name: "Preview recovery" }).click();
  await expect(dialog.getByText("Review proposed changes")).toBeVisible();
  await expect(dialog.getByText("Food & beverage lead", { exact: false })).toBeVisible();
  await expect(dialog.getByText("Decor installation", { exact: true })).toBeVisible();
  await expect(dialog.getByText("8 eligible combinations covered", { exact: false })).toBeVisible();
  await page.screenshot({ path: `${output}/03-recovery-review.png`, fullPage: true });
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  const metric = page.getByRole("region", { name: "Budget snapshot" });
  await expect(metric.getByText("₹75,000")).toBeVisible();
  await expect(metric.getByText("₹1,500")).toBeVisible();

  await page.getByRole("button", { name: "History", exact: true }).filter({ visible: true }).last().click();
  await page.getByRole("button", { name: "Compare to previous" }).click();
  await expect(dialog.getByRole("heading", { name: "Revision comparison" })).toBeVisible();
  await expect(dialog.getByText("Decor installation", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close dialog" }).click();

  await page.getByRole("button", { name: "Budget", exact: true }).filter({ visible: true }).last().click();
  await page.getByRole("button", { name: "Guest catering", exact: true }).filter({ visible: true }).click();
  const inspector = page.getByRole("region", { name: "Entity inspector" });
  await expect(inspector.getByText("Essential lunch service", { exact: true })).toBeVisible();
  await inspector.getByRole("button", { name: "Close inspector" }).click();
  await page.reload();
  await expect(metric.getByText("₹75,000")).toBeVisible();

  await page.getByRole("button", { name: "Change budget" }).click();
  await page.getByLabel(/New total budget/).fill("70000");
  await page.getByRole("button", { name: "Preview recovery" }).click();
  await expect(dialog.getByText("No supported recovery")).toBeVisible();
  await expect(dialog.getByText("₹72,000", { exact: true })).toBeVisible();
  await expect(dialog.getByText("₹9,000", { exact: true })).toBeVisible();
  await expect(dialog.getByText("₹80,000", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply changes" })).toHaveCount(0);
  await page.screenshot({ path: `${output}/04-budget-floor.png`, fullPage: true });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(metric.getByText("₹85,000")).toBeVisible();

  await page.getByRole("button", { name: "Change budget" }).click();
  await page.getByLabel("New guest count").fill("170");
  await page.getByRole("button", { name: "Preview recovery" }).click();
  await expect(dialog.getByText("Guest count", { exact: true })).toBeVisible();
  await expect(dialog.getByText("170", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Discard" }).click();

  // A competing tab change cancels a pending review.
  const otherTab = await context.newPage();
  await otherTab.goto(baseURL);
  await expect(otherTab.getByRole("button", { name: "Change budget" })).toBeVisible();
  await page.getByRole("button", { name: "Change budget" }).click();
  await page.getByLabel(/New total budget/).fill("84000");
  await page.getByRole("button", { name: "Preview recovery" }).click();
  await expect(dialog.getByRole("button", { name: "Apply changes" })).toBeVisible();
  await otherTab.getByRole("button", { name: "Checklist", exact: true }).filter({ visible: true }).last().click();
  await otherTab.getByRole("checkbox", { name: /Verify load-in/ }).filter({ visible: true }).check();
  await expect(page.getByText(/open candidate was discarded/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply changes" })).toHaveCount(0);
  await page.getByText("Export", { exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download JSON" }).click();
  assert.match((await download).suggestedFilename(), /plancoda-.*\.json$/);
  assert.deepEqual(errors, []);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1, hasTouch: true });
  await mobile.goto(baseURL);
  await mobile.getByRole("button", { name: /Explore a sample event/ }).click();
  await expect(mobile.getByRole("button", { name: "Change budget" })).toBeVisible();
  await mobile.getByRole("button", { name: "Dismiss notice" }).click();
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await mobile.screenshot({ path: `${output}/05-mobile-workspace.png`, fullPage: true });
  await mobile.getByRole("button", { name: "Budget", exact: true }).filter({ visible: true }).click();
  await expect(mobile.getByRole("heading", { name: "Budget breakdown" }).filter({ visible: true })).toBeVisible();
  console.log("PASS production Chrome: Plancoda brand, brief, critical path, delay simulation, strategy choice, recovery, revision comparison, guest change, apply, inspector, reload, budget floor, cross-tab invalidation, JSON export, and mobile.");

  const recordedReport = process.env.EVENTIQ_RECORDED_MODAL_REPORT;
  if (recordedReport) {
    const recorded = await browser.newPage({ viewport: { width: 1440, height: 1040 } });
    const outbound = [];
    recorded.on("request", (request) => { if (request.method() === "POST") outbound.push(request.url()); });
    await recorded.goto(baseURL);
    await recorded.getByRole("button", { name: "AI Ops", exact: true }).click();
    const ops = recorded.getByRole("dialog").getByRole("region", { name: "AI operations workspace" });
    await ops.locator('input[type="file"]').setInputFiles(recordedReport);
    await expect(ops.getByText("Imported report", { exact: true })).toBeVisible();
    const wedding = ops.getByRole("option", { name: /wedding/i });
    await ops.getByLabel("Planning run").selectOption(await wedding.getAttribute("value"));
    await expect(ops.getByText("Needs attention", { exact: true })).toBeVisible();
    await expect(ops.getByText("3 / 5", { exact: true })).toBeVisible();
    await expect(ops.getByText("1 / 1 parsed outputs", { exact: true })).toHaveCount(3);
    await expect(ops.getByText(/23 blockers/)).toBeVisible();
    await expect(ops.getByText(/Qwen\/Qwen4-35B-A3B-FP8 · 21\.90 s/)).toBeVisible();
    await expect(ops.getByText("Local fixture", { exact: true })).toHaveCount(0);
    assert.deepEqual(outbound, []);
    await mkdir(".eventiq-local", { recursive: true });
    await recorded.screenshot({ path: ".eventiq-local/recorded-ops-verification.png", fullPage: true });
    console.log("PASS archived Modal evidence: all three outputs, exact provider model and timing, 23 blockers, and no new inference requests.");
  }
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, "exit");
  }
}
