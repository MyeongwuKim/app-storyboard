import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("reuses a Playwright test login separately from guest capture and masks private UI", async (t) => {
  const privateMarker = "fixture-account@example.test";
  const cookie = "local-fixture-session";
  const sessionToken = "fixture-local-storage-session";
  const document = "query Account { account { label } }";
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      privacy: { mask: [".redact"] },
      network: { allowGraphqlReads: [{ url: "/graphql?trace=fixture-trace-secret", operationName: "Account", document }] },
      readiness: { screens: [{ path: "/me", authGate: "#login-gate" }] },
    }),
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
if (location.pathname === "/login") {
  createRoot(document.querySelector("#root")).render(<button onClick={async () => {
    const response = await fetch("/test-login", { method: "POST" });
    localStorage.setItem("fixture-token", (await response.json()).token);
    location.href = "/me";
  }}>Sign in to fixture</button>);
} else {
  let account;
  const token = localStorage.getItem("fixture-token");
  if (document.cookie.includes("fixture=") && token) {
    const result = await fetch("/graphql?trace=fixture-trace-secret", { method: "POST",
      headers: {"Content-Type":"application/json", Authorization: "Bearer " + token},
      body: JSON.stringify({ query: ${JSON.stringify(document)} }) });
    account = (await result.json()).data?.account;
  }
  createRoot(document.querySelector("#root")).render(account
    ? <main><h1>Account dashboard</h1><button className="redact">{account.label}</button></main>
    : <main><h1 id="login-gate">Login required</h1></main>);
}`,
  }, { plugins: [{ name: "test-account-server", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = request.url.split("?")[0];
      if (path === "/test-login" && request.method === "POST") {
        response.setHeader("Set-Cookie", "fixture=" + cookie + "; Path=/; SameSite=Strict");
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ token: sessionToken }));
      } else if (path === "/graphql") {
        response.setHeader("Content-Type", "application/json");
        const ok = request.headers.cookie?.includes(cookie) && request.headers.authorization === "Bearer " + sessionToken && !revoked;
        response.end(JSON.stringify(ok ? { data: { account: { label: privateMarker } } } :
          { errors: [{ message: privateMarker, extensions: { code: "UNAUTHENTICATED" } }] }));
      } else next();
    });
  } }] });
  let revoked = false;
  const privateDir = await mkdtemp(join(tmpdir(), "storyboard-test-session-"));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const storagePath = join(privateDir, "storage.json");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("/login", app.url).href);
  await page.getByRole("button", { name: "Sign in to fixture" }).click();
  await page.getByRole("heading", { name: "Account dashboard" }).waitFor();
  await page.context().storageState({ path: storagePath });
  await page.close();

  const guest = await analyzeProject(app, "--start-url", "/me");
  const authenticated = await analyzeProject(app, "--start-url", "/me", "--storage-state", storagePath);
  const first = (run) => run.manifest.screens[0].instances[0].states[0];
  assert.equal(first(guest).access, "login-required");
  assert.equal(guest.manifest.session, "guest");
  const personal = first(authenticated);
  assert.equal(personal.heading, "Account dashboard");
  assert.equal(personal.readiness.status, "ready");
  assert.equal(authenticated.manifest.session, "storage-state");
  assert.deepEqual(personal.network.responses.map(({ source, status, operation }) => [source, status, operation]), [["test-api", 200, "Account"]]);
  const raw = await readFile(join(authenticated.directory, "result.json"), "utf8");
  for (const value of [privateMarker, cookie, sessionToken, storagePath, "fixture-trace-secret"]) assert(!raw.includes(value));
  assert.equal(personal.elements[0].name, "Redacted element");

  // 캡처에 마스크 색상이 저장되고, 계정 페이지의 비공개 버튼 내용은 원본 픽셀로 남지 않는다.
  const viewerPage = await browser.newPage();
  await viewerPage.goto(await openViewer(t, authenticated.directory));
  const bounds = personal.elements[0].bounds;
  const pixel = await viewerPage.locator(".screen-card img").evaluate(async (image, { x, y }) => {
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.drawImage(image, Math.floor(x + 3), Math.floor(y + 3), 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  }, bounds);
  assert.deepEqual(pixel, [216, 216, 226, 255]);

  const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
  const restoreFromInput = promisify(execFile)(process.execPath, [cli, "capture", "--server-url", app.url,
    "--start-url", "/me", "--storage-state", "-"], { cwd: app.project });
  restoreFromInput.child.stdin.end(await readFile(storagePath));
  const inputResult = await restoreFromInput;
  const streamed = await readFile(join(inputResult.stdout.trim(), "result.json"), "utf8");
  assert.equal(first({ manifest: JSON.parse(streamed) }).heading, "Account dashboard");
  assert.ok(!streamed.includes(sessionToken));

  revoked = true;
  const expired = await analyzeProject(app, "--start-url", "/me", "--storage-state", storagePath);
  assert.equal(first(expired).network.responses[0].outcome, "auth-error");
  assert.equal(first(expired).readiness.status, "condition-unmet");
  assert.match(first(expired).readiness.reasons.join(" "), /login gate/);
  assert(!JSON.stringify(expired.manifest).includes(privateMarker));
});

test("serves a matching GraphQL mock locally and records blocked operations without query strings", async (t) => {
  const document = "query Feed { feed { label } }";
  const hits = [];
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      network: { graphqlMocks: [{ url: "/graphql", operationName: "Feed", document, json: { data: { feed: [{ label: "Mock route" }] } } }] },
      readiness: { screens: [{ path: "/", requiredGraphql: ["Feed"] }] },
    }),
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
const query = (path, query) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query }) });
await Promise.allSettled([query("/graphql?private=test-query-secret", "query Other { other }"), query("/graphql", "mutation Write { create }")]);
const reply = await query("/graphql", ${JSON.stringify(document)});
const result = await reply.json();
createRoot(document.querySelector("#root")).render(<h1>{result.data.feed[0].label}</h1>);`,
  }, { plugins: [{ name: "assert-mocks-are-local", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (!request.url.startsWith("/graphql")) return next();
      hits.push(request.method);
      response.end("{}");
    });
  } }] });
  const run = await analyzeProject(app);
  const frame = run.manifest.screens[0].instances[0].states[0];
  assert.equal(frame.heading, "Mock route");
  assert.equal(frame.readiness.status, "ready");
  assert.equal(frame.network.responses[0].source, "mock");
  assert.deepEqual(frame.network.blocked.map((item) => item.operation).sort(), ["Other", "Write"]);
  assert(!JSON.stringify(run.manifest).includes("test-query-secret"));
  assert.deepEqual(hits, []);
});
