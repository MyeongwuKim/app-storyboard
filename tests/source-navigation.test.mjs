import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import { scopePlan } from "../packages/cli/dist/tab-scope.js";
import { prepareTransitionGraph } from "../packages/cli/dist/transition-plan.js";

test("indexes repeated source navigation and scopes captured routes to their owning tab", async (t) => {
  const base = join(process.cwd(), ".app-storyboard");
  await mkdir(base, { recursive: true });
  const project = await realpath(await mkdtemp(join(base, "navigation-source-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(join(project, "navigation.tsx"), `import { NavLink } from "react-router";
const menu = [{ to: "/studio", labelKey: "myStudio" }, { to: "/settings", label: "Settings" },
  { to: "/missing", label: "Not a route" }] as const;
export function MainNavigation() { return <nav>{menu.map(item => <NavLink to={item.to}>{("label" in item) ? item.label : item.labelKey}</NavLink>)}</nav>; }`);
  await writeFile(join(project, "app.tsx"), `import { Outlet, Route, Routes } from "react-router";
import { MainNavigation } from "./navigation";
function Layout() { return <><main><Outlet /></main><MainNavigation /></>; }
const Screen = () => <h1>Screen</h1>;
export default function App() { return <Routes><Route element={<Layout />}><Route path="/studio" element={<Screen />} />
  <Route path="/settings" element={<Screen />} /><Route path="/settings/detail" element={<Screen />} /></Route></Routes>; }`);
  const { navigation } = indexSourceRelations(project, ["app.tsx", "navigation.tsx"]);
  assert.deepEqual(navigation.map(({ path, label }) => [path, label]), [["/studio", "My Studio"], ["/settings", "Settings"]]);
  assert.ok(navigation.every(({ evidence }) => evidence.file === "navigation.tsx" && evidence.quote.startsWith('"/')));
  const route = (id, path, parentId = null) => ({ id, path, parentId, kind: path ? "route" : "overlay" });
  const plan = {
    projectPath: project, targets: [route("studio", "/studio"), route("settings", "/settings"), route("detail", "/settings/detail", "studio"),
      route("popup", null, "detail")], scenarios: [], fixtures: [],
    structure: { navigation, screens: {}, transitions: [], features: [] },
  };
  assert.deepEqual(scopePlan(plan, ["Settings"]).targets.map(({ id, parentId }) => [id, parentId]),
    [["settings", null], ["detail", null], ["popup", "detail"]]);
  assert.throws(() => scopePlan(plan, ["/missing"]), /Unknown source navigation tab/);

  const savedTransition = { id: "open-details", from: "settings", to: "detail", role: "primary", label: "Open details",
    navigationKind: "entry" };
  const legacy = { ...plan, inventory: { files: ["app.tsx", "navigation.tsx"].map((path) => ({ path, status: "analyzed" })) },
    structure: { ...plan.structure, navigation: undefined, files: {}, transitionGraph: 1, transitions: [savedTransition] } };
  const reloaded = prepareTransitionGraph(legacy).structure;
  assert.deepEqual(reloaded.navigation, navigation);
  assert.equal(reloaded.transitions.find(({ id }) => id === savedTransition.id)?.navigationKind, "entry");
});

test("resolves actual lazy named-export route body before suspense fallback and shared layouts", async (t) => {
  const base = join(process.cwd(), ".app-storyboard");
  await mkdir(base, { recursive: true });
  const project = await realpath(await mkdtemp(join(base, "lazy-source-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const files = {
    "app.tsx": `import { Suspense } from "react"; import { Route, Routes } from "react-router";
import { Gallery, Account } from "./lazy";
const Fallback = () => <p>Loading</p>;
export function App() { return <Routes><Route path="/gallery" element={<Suspense fallback={<Fallback/>}><Gallery/></Suspense>}/>
<Route path="/account" element={<Suspense fallback={<Fallback/>}><Account/></Suspense>}/></Routes>; }`,
    "lazy.tsx": `import { lazy } from "react";
export const Gallery = lazy(() => import("./gallery").then(({ GalleryView }) => ({ default: GalleryView })));
export const Account = lazy(() => import("./account").then(module => ({ default: module.AccountView })));`,
    "gallery.tsx": "export function GalleryView() { return <main>Gallery</main>; }",
    "account.tsx": "export const AccountView = () => <main>Account</main>;",
  };
  await Promise.all(Object.entries(files).map(([path, source]) => writeFile(join(project, path), source)));
  const index = indexSourceRelations(project, Object.keys(files));
  assert.deepEqual(index.routeSources.get("/gallery").entryComponents, ["gallery.tsx"]);
  assert.deepEqual(index.routeSources.get("/account").entryComponents, ["account.tsx"]);
  assert(!index.routeSources.get("/gallery").components.includes("account.tsx"));
});
