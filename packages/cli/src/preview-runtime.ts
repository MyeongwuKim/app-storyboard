import { createRequire } from "node:module";
import { relative, resolve } from "node:path";
import type { Plugin } from "vite";
import type { PreviewPlan } from "@app-storyboard/core/plan";
import { fingerprint } from "./inventory.js";

type ImportRef = PreviewPlan["component"];
const prefix = "/__app_storyboard_preview__/";
const idPattern = /^[a-z0-9]+$/;
const literal = JSON.stringify;

function json(value: string): unknown {
  if (value.length > 150_000) throw new Error("A preview input exceeds the JSON limit.");
  return JSON.parse(value, (key, item) => {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new Error("Invalid key in a preview input.");
    return item;
  });
}

export function previewObject(value: string) {
  const input = json(value);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Preview props and store state must be JSON objects.");
  return input;
}

/** 설치된 패키지를 프로젝트 기준으로 찾는다. 프리뷰와 원본에서 같은 React 및 Provider를 읽는다. */
export function previewPackages(root: string) {
  const project = createRequire(resolve(root, "package.json"));
  return ["react", "react-dom/client", "react-router-dom", "react-router", "@tanstack/react-query"].filter((name) => {
    try { return Boolean(project.resolve(name)); } catch { return false; }
  });
}

/** 검증한 선언형 입력을 React 진입 모듈로 변환한다. props, 저장소, 라우터는 프리뷰 컨텍스트에 한정된다. */
export function renderPreviewModule(plan: PreviewPlan, packages: readonly string[], sourceRoot?: string, appDirectory = sourceRoot,
  secondItemJson?: string, sample?: { layouts: ImportRef[]; values: Record<string, unknown> }) {
  const imports = ['import { createElement as h } from "react";', 'import { createRoot } from "react-dom/client";'];
  const bindings = new Map<string, string>();
  const statements: string[] = [];
  function importPath(file: string) {
    if (!sourceRoot || !appDirectory || sourceRoot === appDirectory) return "/" + file;
    const absolute = resolve(sourceRoot, file);
    const subpath = relative(appDirectory, absolute).replaceAll("\\", "/");
    return subpath.startsWith("../") ? "/@fs/" + absolute.replaceAll("\\", "/") : "/" + subpath;
  }
  function binding(ref: ImportRef) {
    let name = bindings.get(ref.file);
    if (!name) {
      name = "module" + bindings.size;
      bindings.set(ref.file, name);
      imports.push("import * as " + name + " from " + literal(importPath(ref.file)) + ";");
    }
    return name + "[" + literal(ref.exportName) + "]";
  }
  // 예시 값은 새 브라우저 컨텍스트의 React 렌더 직전에만 설정한다.
  if (sample && Object.keys(sample.values).length) {
    statements.push("globalThis.__storyboardRead = " + literal(previewObject(literal(sample.values))) + ";");
  }
  const component = binding(plan.component);
  const props = previewObject(plan.propsJson);
  statements.push("const props = " + literal(props) + ";");
  for (const name of plan.callbacks) statements.push("props[" + literal(name) + "] = () => {};");
  for (const file of plan.styles) imports.push("import " + literal(importPath(file)) + ";");
  if (plan.document.lang) statements.push("document.documentElement.lang = " + literal(plan.document.lang) + ";");
  if (plan.document.htmlClass) statements.push("document.documentElement.className = " + literal(plan.document.htmlClass) + ";");
  if (plan.document.bodyClass) statements.push("document.body.className = " + literal(plan.document.bodyClass) + ";");

  for (const store of plan.stores) {
    statements.push(
      "{ const store = " + binding(store) + ";",
      'if (typeof store?.setState !== "function" || typeof store.getState !== "function") throw new Error("Preview store does not expose getState/setState.");',
      "if (store.persist && !store.persist.hasHydrated()) await store.persist.rehydrate();",
      "const seed = " + literal(previewObject(store.stateJson)) + ";",
      "const current = store.getState();",
      'for (const key of Object.keys(seed)) if (!Object.hasOwn(current, key) || typeof current[key] === "function") throw new Error("Unsupported preview store field: " + key);',
      "store.setState(seed); }",
    );
  }

  let element = "h(" + component + ", props)";
  // 반복 호출의 두 대표 항목을 원본 목록의 children으로 넘긴다. 콜백은 두 항목 모두 비활성화한다.
  if (secondItemJson) {
    statements.push("const second = " + literal(previewObject(secondItemJson)) + ";");
    for (const name of plan.callbacks) statements.push("second[" + literal(name) + "] = () => {};");
    element = "[h(" + component + ", {...props, key: 0}), h(" + component + ", {...second, key: 1})]";
  }
  for (const provider of [...plan.providers].reverse()) {
    const value = previewObject(provider.propsJson);
    element = "h(" + binding(provider) + (provider.kind === "context" ? ".Provider" : "") + ", " + literal(value) + ", " + element + ")";
  }
  if (plan.router) {
    const router = packages.find((name) => name === "react-router-dom") ?? packages.find((name) => name === "react-router");
    if (!router) throw new Error("The project does not provide React Router.");
    if (plan.router.mode === "data") {
      imports.push("import { createMemoryRouter, RouterProvider } from " + literal(router) + ";");
      const loader = plan.router.loaderDataJson === null ? "" : ", loader: () => (" + literal(json(plan.router.loaderDataJson)) + ")";
      let route = "{path: " + literal(plan.router.pattern) + ", element: " + element + loader + "}";
      for (const layout of [...sample?.layouts ?? []].reverse()) {
        route = "{element:h(" + binding(layout) + "), children:[" + route + "]}";
      }
      statements.push("const router = createMemoryRouter([" + route + "], {initialEntries: [" + literal(plan.router.entry) + "]});");
      element = "h(RouterProvider, { router })";
    } else if (plan.router.mode === "tree") {
      imports.push("import { MemoryRouter } from " + literal(router) + ";");
      element = "h(MemoryRouter, {initialEntries: [" + literal(plan.router.entry) + "]}, " + element + ")";
    } else {
      imports.push("import { MemoryRouter, Routes, Route } from " + literal(router) + ";");
      let nested = "h(Route, {path: " + literal(plan.router.pattern) + ", element: " + element + "})";
      for (const layout of [...sample?.layouts ?? []].reverse()) {
        nested = "h(Route, {element:h(" + binding(layout) + ")}, " + nested + ")";
      }
      element = "h(MemoryRouter, {initialEntries: [" + literal(plan.router.entry) + "]}, h(Routes, null, " + nested + "))";
    }
  }
  if (plan.queryClient) {
    if (!packages.includes("@tanstack/react-query")) throw new Error("The project does not provide TanStack Query.");
    imports.push('import { QueryClient, QueryClientProvider } from "@tanstack/react-query";');
    statements.push("const client = new QueryClient({defaultOptions: {queries: {retry: false, refetchOnWindowFocus: false}, mutations: {retry: false}}});");
    for (const seed of plan.queryClient.seeds) {
      const key = json(seed.keyJson);
      if (!Array.isArray(key)) throw new Error("A query-cache key must be an array.");
      statements.push("client.setQueryData(" + literal(key) + ", " + literal(json(seed.dataJson)) + ");");
    }
    element = "h(QueryClientProvider, {client}, " + element + ")";
  }
  statements.push('createRoot(document.getElementById("root")).render(' + element + ");");
  return imports.concat(statements).join("\n");
}

/** 원본 저장소에 파일을 생성하지 않고, 등록된 프리뷰 HTML과 진입 모듈만 로컬에서 제공한다. */
export function previewEntries(root: string) {
  const modules = new Map<string, string>();
  const virtualRoot = resolve(root, "." + prefix);
  function key(id: string) {
    const name = id.slice(id.lastIndexOf("/") + 1, -3);
    return id.endsWith(".js") && idPattern.test(name) && modules.has(name) ? name : undefined;
  }
  const plugin: Plugin = {
    name: "app-storyboard:component-preview",
    enforce: "pre",
    resolveId(source) {
      if (source.startsWith(prefix) && key(source)) return resolve(root, "." + source);
    },
    load(id) {
      const name = id.startsWith(virtualRoot + "/") && key(id);
      if (name) return modules.get(name);
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? "/", "http://localhost").pathname;
        if (!path.startsWith(prefix) || !path.endsWith(".html")) return next();
        const name = path.slice(prefix.length, -5);
        if (request.method !== "GET" || !idPattern.test(name) || !modules.has(name)) return next();
        const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
          '<body><div id="root"></div><script type="module" src="' + prefix + name + '.js"></script></body></html>';
        try {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.end(await server.transformIndexHtml(path, html));
        } catch (error) {
          next(error);
        }
      });
    },
  };
  return { plugin, register(code: string) {
    const name = fingerprint(code).slice(0, 24);
    modules.set(name, code);
    return { documentPath: prefix + name + ".html", modulePath: prefix + name + ".js" };
  } };
}
