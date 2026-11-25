import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("keeps query variants as states unless the query key defines screen identity", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `import React from "react";
import {createRoot} from "react-dom/client";
const query = new URLSearchParams(location.search);
createRoot(document.getElementById("root")!).render(<h1>{query.get("tab") ?? query.get("q")}</h1>);` });
  const first = await analyzeProject(app, "--start-url", "/?tab=reviews&size=10", "--start-url", "/?size=10&tab=reviews", "--start-url", "/?tab=notes");
  const [screen] = first.manifest.screens;
  assert.equal(first.manifest.screens.length, 1);
  assert.equal(screen.instances.length, 1);
  assert.equal(screen.instances[0].states.length, 2);
  assert.deepEqual(screen.instances[0].observedUrls.map((href) => new URL(href).search).sort(),
    ["?size=10&tab=reviews", "?tab=notes", "?tab=reviews&size=10"]);

  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({ screenQueryKeys: ["q"] }));
  const bySearch = await analyzeProject(app, "--start-url", "/?q=Seoul", "--start-url", "/?q=Busan");
  assert.deepEqual(bySearch.manifest.screens.map(({ query }) => query), [{ q: ["Seoul"] }, { q: ["Busan"] }]);
  assert.deepEqual(bySearch.manifest.screens.map(({ instances }) => new URL(instances[0].url).search), ["?q=Seoul", "?q=Busan"]);
});
