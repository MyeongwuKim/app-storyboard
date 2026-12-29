import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { openViewer } from "./support/project.mjs";

test("switches saved sessions on one URL without mixing capture files or screen details", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "storyboard-sessions-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const viewport = { width: 390, height: 844 };
  const page = await browser.newPage({ viewport });
  const file = "captures/shared.png";
  const capturedAt = new Date().toISOString();
  const url = "http://127.0.0.1:4173/me";

  async function saveRun(session, title, color, access) {
    const directory = join(output, session);
    await mkdir(join(directory, "captures"), { recursive: true });
    await page.setContent(`<body style="background:${color}"><h1>${title}</h1></body>`);
    const image = await page.screenshot({ path: join(directory, file) });
    const manifest = {
      schemaVersion: 1, projectPath: "/test/project", viewport, startUrl: url, startedAt: capturedAt, finishedAt: capturedAt, session,
      screens: [{ id: "me", title, pathname: "/me", instances: [{ id: "me", url, initialStateId: "initial", states: [
        { id: "initial", heading: title, url, access, capture: { ...viewport, kind: "viewport", file, capturedAt } },
      ] }] }],
    };
    await writeFile(join(directory, "result.json"), JSON.stringify(manifest));
    return { directory, image };
  }

  const guest = await saveRun("guest", "Sign in to continue", "white", "login-required");
  const authenticated = await saveRun("storage-state", "Your test account", "thistle");
  const viewerUrl = await openViewer(t, guest.directory, authenticated.directory);
  await page.goto(viewerUrl);
  const picker = page.getByRole("combobox", { name: "Capture session" });
  const guestCard = page.getByRole("button", { name: "Open screen Sign in to continue" });
  const signedInCard = page.getByRole("button", { name: "Open screen Your test account" });
  const details = page.getByRole("complementary", { name: "Screen details" });
  await guestCard.click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await details.getByText("Login required").waitFor();
  assert.equal(await picker.inputValue(), "1");
  assert.equal(await picker.locator("option:checked").textContent(), "Guest");
  assert.equal(await guestCard.locator("img").getAttribute("src"), `/runs/1/${file}`);

  await page.route("**/runs/2/result.json", (route) => route.fulfill({ status: 503 }));
  await picker.selectOption({ label: "Test session" });
  await page.getByRole("alert").filter({ hasText: "HTTP 503" }).waitFor();
  assert.equal(await picker.inputValue(), "1");
  assert.ok(await details.isVisible());
  await page.unroute("**/runs/2/result.json");

  await picker.focus();
  await picker.selectOption({ label: "Test session" });
  await signedInCard.waitFor();
  assert.equal(await guestCard.count(), 0);
  assert.equal(await details.count(), 0);
  assert.ok(await picker.evaluate((element) => document.activeElement === element));
  await signedInCard.click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  const detailImage = details.getByRole("img");
  assert.equal(await detailImage.getAttribute("src"), `/runs/2/${file}`);
  assert.equal(await signedInCard.locator("img").getAttribute("src"), `/runs/2/${file}`);
  assert.equal(await details.getByText("Login required").count(), 0);

  for (const [path, expected] of [[`/runs/1/${file}`, guest.image], [`/runs/2/${file}`, authenticated.image], [`/${file}`, guest.image]]) {
    const response = await page.request.get(new URL(path, viewerUrl).href);
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.body(), expected);
  }
  const missing = await page.request.get(new URL(`/runs/3/${file}`, viewerUrl).href);
  assert.equal(missing.status(), 404);
  await picker.selectOption({ label: "Guest" });
  await guestCard.waitFor();
  assert.equal(page.url(), `${viewerUrl}/`);
});
