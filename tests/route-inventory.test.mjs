import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { routeInventory } from "../packages/core/dist/route-inventory.js";

async function inventory(t, files, prepare) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "storyboard-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(async ([name, content]) => {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }));
  await prepare?.(root);
  return routeInventory(root);
}

test("browser inventory resolves nested and aliased paths, ignoring redirects and unreachable modules", async t => {
  const result = await inventory(t, {
    "index.html": '<script type="module" src="/src/main.tsx"></script>',
    "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    "src/paths.ts": 'export const DIRECTORY = "/people"; export const detail = ":id";',
    "src/main.tsx": `import { Route as Page, Routes, Navigate as Redirect, HashRouter, BrowserRouter } from "react-router-dom";
      import { DIRECTORY, detail } from "@/paths";
      const Router = mobile ? HashRouter : BrowserRouter;
      export const app = <Router><Routes>
        <Page path="/" element={<Redirect to={DIRECTORY} />} />
        <Page path="/retired" element={(<Redirect to="/people" />)} />
        <Page path="/blank" element={null} />
        <Page path="/unknown" {...runtime} element={<Unknown />} />
        <Page element={<Auth />}>
          <Page path={DIRECTORY} element={<Layout />}>
            <Page index element={<List />} />
            <Page path={detail} Component={Person} />
            <Page path="old" element={<Redirect to="/" replace />} />
          </Page>
          <Page path="teams"><Page path=":id" element={<Team />} /></Page>
          <Page path={unknown}><Page path="ghost" element={<Ghost />} /></Page>
        </Page>
      </Routes></Router>;`,
    "src/unused.tsx": 'import { Route } from "react-router"; export const old = <Route path="/stale" element={<Old />} />;',
  });
  assert.deepEqual(result, { hash: false, paths: ["/people", "/people/:id", "/teams/:id"] });
});

test("inventory does not scan unrelated or generated sources without a local entry", async t => {
  const other = 'import { Route } from "react-router"; export const app = <Route path="/unrelated" element={<Old />} />;';
  assert.deepEqual(await inventory(t, {
    "src/Unused.tsx": other, "dist/main.tsx": other, "notes/lab.tsx": other,
  }), { hash: false, paths: [] });
  assert.deepEqual(await inventory(t, {
    "src/main.tsx": 'import "./linked"; import "../dist/main";', "dist/main.tsx": other,
  }, root => symlink(join(root, "dist/main.tsx"), join(root, "src/linked.tsx"))), { hash: false, paths: [] });
});

test("JSX inventory applies the only confirmed basename and refuses ambiguous deployments", async t => {
  const app = wrapper => inventory(t, { "main.tsx": `
    import { BrowserRouter, Route, Routes } from "react-router";
    const BASE = "/portal/";
    const tree = <Routes><Route path="/" element={<Home />} /><Route path="/members/:id?" element={<Profile />} /></Routes>;
    export const app = <>${wrapper}</>;` });
  assert.deepEqual(await app('<BrowserRouter basename={BASE}>{tree}</BrowserRouter>'),
    { hash: false, paths: ["/portal", "/portal/members/:id?"] });
  assert.deepEqual(await app('<BrowserRouter basename={runtime}>{tree}</BrowserRouter>'), { hash: false, paths: [] });
  assert.deepEqual(await app('<BrowserRouter basename="/one">{tree}</BrowserRouter><BrowserRouter basename="/two">{tree}</BrowserRouter>'),
    { hash: false, paths: [] });
});

test("hash inventory checks route dictionaries against render branches and includes finite menu paths", async t => {
  const result = await inventory(t, {
    "src/main.tsx": `import { HashRouter as Router } from "react-router";
      const HOME = "#/desk";
      const ROUTE_PATH = { home: HOME, tools: "/tools", old: "/archive", retired: "/legacy" };
      const SIGN_IN_ROUTE_PATH = "/sign-in";
      const AUTH_CALLBACK_ROUTE_PATH = "/oauth/return";
      const server = { files: "/api/files" };
      const groups = [["color"], ["time", "user"]] as const;
      function renderRoute(route) {
        switch (route) {
          case "home":
          case "old":
          case "retired": return null;
          case "tools": return <Tools />;
        }
      }
      function goHome() { navigate(ROUTE_PATH.home); }
      function requireLogin() { navigate(SIGN_IN_ROUTE_PATH); }
      export const app = <Router><Desk />{groups.map(keys => keys.map(key =>
        <button onClick={() => goPage("/tools/" + key)}>{key}</button>))}</Router>;`,
    "src/Old.stories.tsx": 'import { BrowserRouter, Route } from "react-router"; export const old = <BrowserRouter><Route path="/story" element={<Old />} /></BrowserRouter>;',
  });
  assert.deepEqual(result, { hash: true, paths: ["/desk", "/sign-in", "/tools", "/tools/color", "/tools/time", "/tools/user"] });
});

test("hash data-router inventory reuses nested route patterns without memory-only or redirect screens", async t => {
  const result = await inventory(t, {
    "main.tsx": `import { createHashRouter as make, createMemoryRouter, Navigate } from "react-router";
      const example = createMemoryRouter([{ path: "/preview", Component: Example }]);
      const screens = [{ path: "orders", children: [
        { index: true, Component: List }, { path: ":order", Component: Detail },
        { path: "old", element: <Navigate to="/orders" /> }
      ] }];
      export const router = make(screens, { basename: "/shop" });`,
  });
  assert.deepEqual(result, { hash: true, paths: ["/shop/orders", "/shop/orders/:order"] });
});

test("records role conditions on navigation without equating menu visibility with authorization", async t => {
  const result = await inventory(t, { "main.tsx": `import {BrowserRouter, Route, Link} from "react-router";
    const team = "/team";
    const isOwner = user?.role === "OWNER";
    const app = <BrowserRouter basename="/app">
      <Route path="/team" element={<Team />} /><Route path="/desk" element={<Desk />} />
      {isOwner && <Link to={team}>Team</Link>}
      {user.role !== "ADMIN" ? null : <Item onOpen={() => navigate("/desk")} />}
      {user.role === "OWNER" || <Item onOpen={() => navigate("/team")} />}
      {article.role === "presentation" && <span>Decoration</span>}
      {user.role === "ADMIN" && <Link to="/unknown">Unknown</Link>}
      {user.role === "EDITOR" && <Link to={unresolved}>Unknown</Link>}
      <Link to="/desk">Desk</Link>
    </BrowserRouter>` });
  assert.deepEqual(result.roleHints, [
    { path: "/app/team", role: "OWNER", file: "main.tsx", line: 3 },
    { path: "/app/desk", role: "ADMIN", file: "main.tsx", line: 7 },
  ]);
});
