import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fingerprint, inventoryProject } from "../packages/cli/dist/inventory.js";

async function fixture(t, files) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "storyboard-inventory-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(async ([name, content]) => {
    const path = join(root, name);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, content);
  }));
  return root;
}

test("inventory bounds directory and file work without reordering sources or changing the project fingerprint", async t => {
  const modules = Array.from({ length: 32 }, (_, i) => "src/part-" + i + "/Card.tsx");
  const contents = Object.fromEntries(modules.map((path, i) => [path, "export const entry = " + i + ";"]));
  const input = { ...contents, "main.tsx": "export {};", "package.json": "{}", "src/screens/Profile.tsx": "export default 'Profile';" };
  const root = await fixture(t, { ...input, "reports/ignored.ts": "export const stale = 1;" });
  const output = join(root, "reports");
  const expectedPaths = ["package.json", "main.tsx", "src/screens/Profile.tsx", ...modules.sort((a, b) => a.localeCompare(b))];
  const expectedHash = fingerprint(JSON.stringify(Object.entries(input).map(([path, text]) => [path, fingerprint(text)]).sort()));
  const baseline = await inventoryProject(root, output);

  const peak = {};
  // 첫 항목이 늦게 끝나더라도 결과는 검토 우선순위와 경로 순서를 유지해야 한다.
  for (const method of ["readdir", "lstat", "readFile"]) {
    let active = 0;
    peak[method] = 0;
    const original = fs[method];
    t.mock.method(fs, method, async (path, ...args) => {
      peak[method] = Math.max(peak[method], ++active);
      try {
        await delay(String(path).endsWith("package.json") ? 10 : 1);
        return await original(path, ...args);
      } finally { active--; }
    });
  }
  syncBuiltinESMExports();
  try {
    const result = await inventoryProject(root, output);
    assert.deepEqual(result, baseline);
    assert.equal(result.fingerprint, expectedHash);
    assert.deepEqual(result.files.map(file => file.path), expectedPaths);
    assert.deepEqual(result.sources.map(({ file }) => file.path), expectedPaths);
    result.sources.forEach(({ file }, index) => assert.equal(file, result.files[index]));
    for (const [operation, count] of Object.entries(peak)) {
      assert.ok(count > 1 && count <= 8, operation + " peak: " + count);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("inventory keeps exclusions, asset hashes and the distinction between vanished and unreadable files", async t => {
  const root = await fixture(t, {
    "index.html": "<main>fixture</main>",
    "account.json": JSON.stringify({ cookies: [], origins: [] }),
    ".env": "fixture-only",
    "public/sample.png": Buffer.from([0, 1, 2]),
    "gone.ts": "removed",
    "unreadable.ts": "read error",
    "empty.ts": " ",
    "node_modules/skip.ts": "ignored",
  });
  await fs.symlink(join(root, "index.html"), join(root, "link.ts"));
  for (const [method, suffix] of [["lstat", "gone.ts"], ["readFile", "unreadable.ts"]]) {
    const original = fs[method];
    t.mock.method(fs, method, async (path, ...args) => {
      if (String(path).endsWith(suffix)) throw Object.assign(new Error("fixture"), { code: "ENOENT" });
      return original(path, ...args);
    });
  }
  syncBuiltinESMExports();
  try {
    const result = await inventoryProject(root, join(root, "reports"));
    assert.deepEqual(result.sources.map(({ file }) => file.path), ["index.html"]);
    const files = Object.fromEntries(result.files.map(file => [file.path, file]));
    assert.equal(files["gone.ts"], undefined);
    assert.equal(files["unreadable.ts"].reason, "File could not be read");
    assert.equal(files["account.json"].reason, "Private credentials or browser state");
    assert.equal(files["account.json"].hash, undefined);
    assert.equal(files[".env"].bytes, 0);
    assert.equal(files[".env"].hash, undefined);
    assert.equal(files["empty.ts"].reason, "Empty or binary file");
    assert.equal(files["link.ts"].reason, "Non-regular file or path outside the project");
    assert.equal(files["node_modules/skip.ts"], undefined);
    assert.equal(files["public/sample.png"].status, "excluded");
    assert.equal(files["public/sample.png"].hash, fingerprint(Buffer.from([0, 1, 2])));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("an output directory reached through a path alias is excluded from its real project", async t => {
  const root = await fixture(t, { "src/main.ts": "export {};", "reports/result.ts": "export const saved = true;" });
  const alias = join(root, "output-alias");
  await fs.symlink(join(root, "reports"), alias, "dir");
  const inventory = await inventoryProject(root, alias);
  assert.deepEqual(inventory.sources.map(({ file }) => file.path), ["src/main.ts"]);
});
