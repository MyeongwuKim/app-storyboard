import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { chromium } from "playwright";
import { openViewer } from "./support/project.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("explicit wireframe analysis draws JSX without starting the target or planning replay", async (t) => {
  const output = fileURLToPath(new URL("../.app-storyboard", import.meta.url));
  await mkdir(output, { recursive: true });
  const root = await mkdtemp(join(output, "wireframe-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "vite.config.ts": 'throw new Error("source analysis must not load Vite config");',
    "App.tsx": `import { Suspense, lazy, useState } from "react";
import { NavLink, Outlet, Route, Routes } from "react-router-dom";
const tabs = [{ to: "/", label: "Library" }, { to: "/account", label: "Account" }];
const Library = lazy(() => import("./Library"));
function shell(page: React.ReactNode) { return <Suspense>{page}</Suspense>; }
function Layout() { return <><Outlet /><nav className="fixed bottom-0"><div className="grid grid-cols-2">
  {tabs.map(tab => <NavLink key={tab.to} to={tab.to}>{tab.label}</NavLink>)}</div></nav></>; }
export function App() { return <Routes><Route element={<Layout />}>
  <Route index element={shell(<Library />)} />
  <Route path="account" element={<main><h1>Account</h1><input placeholder="Name" />
    <NavLink to="/reading-notes">Reading notes</NavLink></main>} />
  <Route path="reading-notes" element={<main><h1>Reading notes</h1></main>} />
  <Route path="account/import" element={<main><h1>Deferred import</h1></main>} />
</Route></Routes>; }
`,
    "Library.tsx": `import { useState } from "react";
import { Book } from "./Book";
declare const books: {id:string; name:string}[];
declare const isFetching: boolean;
export default function Library() {
  const [selected, setSelected] = useState<string>();
  return <main><header><h1>Library</h1></header><div className="grid grid-cols-2">
    {books.map(book => <Book key={book.id} book={book} onOpen={setSelected} />)}
  </div>{selected && isFetching && <BookDetailSkeleton />}{selected && <BookDialog selected={selected} />}</main>;
}
function BookDetailSkeleton() {
  return <dialog open aria-label="Loading book"><span>Loading</span></dialog>;
}
function BookDialog({ selected }: {selected: string}) {
  const [details, showDetails] = useState(false);
  return <dialog open><h2>Book details</h2><p>{selected}</p><button onClick={() => showDetails(true)}>Show publisher</button>
    {details && <section aria-label="Publisher"><h3>Publisher</h3></section>}
  </dialog>;
}
`,
    "Book.tsx": `export function Book({ book, onOpen }: { book: { id: string; name: string }; onOpen: (id: string) => void }) {
  return <article role="button" onClick={() => onOpen(book.id)}><img alt="Cover" /><h2>{book.name}</h2></article>;
}
`,
    "agent.cjs": `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const raw = fs.readFileSync(0, 'utf8');
const input = JSON.parse(raw.split('Input data:\\n').at(-1));
const review = raw.includes('Mode: discover');
if (!review && !raw.includes('Mode: source-integrate') || input.planning || input.unresolved?.length) process.exit(3);
const output = review ? {app:{summary:'Library',stack:['React'],devScript:null},targets:[],scenarios:[],fixtures:[],files:input.files.map(file=>{
  const line=file.content.split('\\n').find(line=>line.split('\\t')[1]?.trim());
  return {path:file.path,summary:'Inspected original source',evidence:{file:file.sourcePath,line:Number(line.split('\\t')[0]),quote:line.split('\\t').slice(1).join('\\t').trim()}};
})} : {reviewed:input.entries.map(({id,evidence})=>({id,evidence:evidence[0]})),targets:[],transitions:[]};
const library = input.entries?.find(entry=>entry.path==='/');
if (library) {
  const lines = input.files.find(file=>file.path==='Library.tsx').content.split('\\n');
  const evidence = ['<dialog open aria-label="Loading book">', '<BookDialog selected={selected} />'].map(quote=>({
    file:'Library.tsx', line:Number(lines.find(line=>line.includes(quote)).split('\\t')[0]), quote,
  }));
  output.targets.push({id:'library.BookDialog',title:'Book details',kind:'overlay',group:null,parentId:library.id,
    path:null,requiresAuth:false,preconditions:[],evidence});
}
fs.writeFileSync(args[args.indexOf('--output-last-message')+1], JSON.stringify(output));
`,
  };
  for (const [path, content] of Object.entries(files)) await writeFile(join(root, path), content, { mode: path === "agent.cjs" ? 0o755 : 0o644 });
  const cliResult = await run(process.execPath, [cli, "wireframe", "--project", root, "--no-view"], {
    cwd: root, env: { ...process.env, APP_STORYBOARD_CODEX: join(root, "agent.cjs") },
  });
  const result = JSON.parse(await readFile(join(cliResult.stdout.trim(), "result.json"), "utf8"));
  assert.deepEqual(result.screens, []);
  assert.deepEqual(result.transitions, []);
  const { wireframes, targets, structure } = result.discovery;
  const home = targets.find(({ path }) => path === "/");
  const detail = targets.find(({ title, parentId }) => title === "Book details" && parentId === home.id);
  assert(detail, JSON.stringify(targets.map(({ title, parentId }) => [title, parentId])));
  assert.equal(detail.id, "library.BookDialog");
  assert.equal(wireframes.find(({ targetId }) => targetId === detail.id).elements[0].tag, "BookDialog");
  assert(!wireframes.some(({ elements }) => elements.some(({ label }) => label === "Loading book")));
  assert(targets.some(({ title, parentId }) => title === "Publisher" && parentId === detail.id));
  const elements = [...wireframes.find(({ targetId }) => targetId === home.id).elements];
  for (const element of elements) elements.push(...element.children);
  assert(elements.some(({ repeat }) => repeat === "books"));
  assert(elements.some(({ kind, label }) => kind === "image" && label === "Cover"));
  assert(elements.some(({ layout, columns }) => layout === "grid" && columns === 2));
  assert.deepEqual(structure.navigation.map(({ label }) => label), ["Library", "Account"]);
  assert.equal(targets.find(({ path }) => path === "/account/import").parentId, null);
  const event = elements.find(({ tag, events }) => tag === "article" && events.length).events[0];
  assert(event.callGraph.edges.some(({ relation }) => relation === "prop-callback"));
  assert(event.transitions.some((id) => structure.transitions.some((edge) => edge.id === id && edge.to === detail.id && edge.provenance === "inferred")));
  assert(structure.transitions.some(({ provenance }) => provenance === "source"));
  assert.equal(structure.relationshipAnalysis.status, "complete", JSON.stringify(result.discovery.diagnostics));
  assert(Object.values(structure.relationshipAnalysis.evidence).every(({ file }) => file === "App.tsx"));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, cliResult.stdout.trim()));
  await page.locator(".wireframe-frame").first().waitFor();
  assert.deepEqual(await page.locator(".board-tab h2").allTextContents(), ["Library", "Account"]);
  assert.equal(await page.locator(".board-tab .board-section").count(), 0);
  const notes = page.locator(".wireframe-frame").filter({ hasText: "/reading-notes" });
  assert.equal(await notes.getAttribute("data-section"), "Account");
  assert.equal(await notes.getAttribute("data-root"), "false");
  await page.getByRole("searchbox", { name: "Search screens" }).fill("reading notes");
  assert.equal(await page.locator(".wireframe-frame").count(), 2);
  assert.deepEqual(await page.locator(".wireframe-frame[data-root='true'] .wireframe-open .frame-path").allTextContents(), ["/account"]);
});
