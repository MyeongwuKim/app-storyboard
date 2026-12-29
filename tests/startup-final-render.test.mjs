import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { capturePage } from "@app-storyboard/core/capture-page";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { startProject } from "./support/project.mjs";

// 초기 안정화 이후, 실제 촬영 직전의 렌더 완료를 시간 지연 없이 재현한다.
async function lateScreen(t, initial, final, rule = {}) {
  const writes = [];
  const app = await startProject(
    t,
    {
      "index.html": `<main>${initial}</main><script type="module">
 await fetch("/graphql",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({query:"mutation Maintenance { refresh }"})}).catch(()=>{});
 </script>`,
    },
    {
      plugins: [
        {
          name: "no-writes",
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (["GET", "HEAD"].includes(req.method)) return next();
              writes.push(req.method);
              res.writeHead(403).end();
            });
          },
        },
      ],
    },
  );
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const hook = {
    async newContext(options) {
      const context = await browser.newContext(options);
      context.on("page", (page) => {
        const screenshot = page.screenshot.bind(page);
        page.screenshot = async (options) => {
          await page.evaluate((html) => {
            document.querySelector("main").innerHTML = html;
          }, final);
          return screenshot(options);
        };
      });
      return context;
    },
  };
  const frame = await capturePage(
    hook,
    new URL(app.url),
    app.project,
    networkSettingsSchema.parse({}),
    { width: 390, height: 844 },
    readinessSettingsSchema.parse({ stableForMs: 50, maxWaitMs: 1000, screens: [{ path: "/", ...rule }] }),
    [],
  );
  assert.ok(frame.ok, frame.error?.message);
  assert.deepEqual(writes, []);
  assert.deepEqual(
    frame.network.blocked.map((b) => b.operation),
    ["Maintenance"],
  );
  return frame;
}
const shell = "<p>Local workspace</p>";
const ready = "<h1>Dashboard</h1><button>Open</button>";
test("a late usable startup render can clear a shell-only failure", async (t) => {
  const frame = await lateScreen(t, shell, ready);
  assert.equal(frame.heading, "Dashboard");
  assert.equal(frame.readiness.status, "ready");
});
test("a late error or access gate keeps blocked startup work unverified", async (t) => {
  for (const [html, rule] of [
    [ready + '<p role="alert">Unavailable</p>'],
    [ready + '<p id="gate">Members only</p>', { roleGate: "#gate" }],
    [shell],
    [ready, { failOnBlockedData: true }],
  ]) {
    const frame = await lateScreen(t, ready, html, rule);
    assert.equal(frame.readiness.status, "condition-unmet", html);
  }
});
