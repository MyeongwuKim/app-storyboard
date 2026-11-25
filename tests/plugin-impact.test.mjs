import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, createServer } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject } from "./support/project.mjs";

const sampleCount = 5;
const median = (values) => Number([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2));

test("measures the same Vite project before instrumentation, with it and after removal", { timeout: 90_000 }, async (t) => {
  const fixture = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React,{useLayoutEffect,useState} from "react";
import {createRoot} from "react-dom/client";
function Home() {
  const [inspected,setInspected] = useState(false);
  useLayoutEffect(() => performance.mark("fixture-mounted"), []);
  return <main><h1>Harbor inspection</h1><button onClick={() => setInspected(true)}>Inspect</button>
    {inspected && <p>Inspection complete</p>}<a href="/log">Log</a></main>;
}
createRoot(document.getElementById("root")!).render(location.pathname === "/log" ? <h1>Log ready</h1> : <Home />);`,
  });
  let active = fixture.vite;
  t.after(() => active.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const results = [];
  let expectedImage;
  let expectedActionImage;
  for (const [index, stage] of ["before", "instrumented", "removed"].entries()) {
    const enabled = stage === "instrumented";
    if (index > 0) {
      await active.close();
      active = await createServer({ root: fixture.project, configFile: false,
        cacheDir: "node_modules/.vite", server: { host: "127.0.0.1", hmr: false },
        plugins: enabled ? [storyboard()] : [] });
      await active.listen();
    }

    const transform = [];
    const firstRender = [];
    const address = active.resolvedUrls.local[0];
    await active.transformRequest("/main.tsx");
    const warmup = await browser.newPage();
    await warmup.goto(address);
    await warmup.getByRole("button", { name: "Inspect" }).waitFor();
    await warmup.close();
    for (let sample = 0; sample < sampleCount; sample++) {
      active.moduleGraph.invalidateAll();
      const start = performance.now();
      const transformed = await active.transformRequest("/main.tsx");
      transform.push(performance.now() - start);
      assert.equal(transformed.code.includes("data-app-storyboard-source"), enabled);

      const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
      await page.goto(address);
      const button = page.getByRole("button", { name: "Inspect" });
      await button.waitFor();
      firstRender.push(await page.evaluate(() => performance.getEntriesByName("fixture-mounted")[0].startTime));
      if (sample === 0) {
        const captured = await page.screenshot();
        expectedImage ??= captured;
        assert.deepEqual(captured, expectedImage);
        assert.equal(Boolean(await button.getAttribute("data-app-storyboard-source")), enabled);
        await button.click();
        await page.getByText("Inspection complete", { exact: true }).waitFor();
        const actionCapture = await page.screenshot();
        expectedActionImage ??= actionCapture;
        assert.deepEqual(actionCapture, expectedActionImage);
        await page.getByRole("link", { name: "Log", exact: true }).click();
        await page.getByRole("heading", { name: "Log ready", exact: true }).waitFor();
        assert.equal(new URL(page.url()).pathname, "/log");
      }
      await page.close();
    }
    results.push({ stage, transformMs: transform.map((value) => Number(value.toFixed(2))), firstRenderMs: firstRender,
      medianTransformMs: median(transform), medianFirstRenderMs: median(firstRender) });
  }

  await active.close();
  const production = await build({ root: fixture.project, configFile: false, plugins: [storyboard()], build: { write: false } });
  assert.ok(production.output.every((item) => item.type !== "chunk" || !item.code.includes("data-app-storyboard-source")));
  const before = results[0];
  const evidence = fileURLToPath(new URL("../.app-storyboard/evidence/", import.meta.url));
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, "plugin-impact.json"), JSON.stringify({
    methodology: "Same project and dependency cache, five samples per server configuration after one warmup. Vite module transform after invalidation, then browser navigation to React layout-effect mark in a fresh Chromium context.",
    environment: { node: process.version, platform: process.platform, arch: process.arch, chromium: browser.version() },
    samples: results.map((result) => ({ ...result,
      deltaTransformMs: Number((result.medianTransformMs - before.medianTransformMs).toFixed(2)),
      deltaFirstRenderMs: Number((result.medianFirstRenderMs - before.medianFirstRenderMs).toFixed(2)) })),
  }, null, 2) + "\n");
});
