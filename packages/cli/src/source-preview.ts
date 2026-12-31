import { sourceStyles } from "./source-styles.js";
import { constants, existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { SourceBoard, BoardImage } from "@app-storyboard/core/board-model";
import type { PreviewPlan } from "@app-storyboard/core/plan";
import { openPreviewBrowser } from "@app-storyboard/core/preview-capture";
import { compilerOptions, createProjectCode, functionNode, projectFile } from "@app-storyboard/core/project-code";
import { networkSettingsSchema, privacySettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { previewEntries, previewPackages, renderPreviewModule } from "./preview-runtime.js";
import { previewReadPlugin, previewReads, type PreviewRead } from "./source-preview-reads.js";
import { sampleInputs } from "./source-preview-data.js";
import { startProjectServer } from "./runtime.js";

type Component = SourceBoard["graph"]["components"][number];
type Candidate = { plan: PreviewPlan; image: BoardImage; second?: string; priority: number;
  reads?: PreviewRead[]; emptyReads?: boolean; layouts?: PreviewPlan["component"][] };
type Export = { component: PreviewPlan["component"]; fn: ts.FunctionLikeDeclaration };
type Repeat = { item: ts.JsxOpeningLikeElement; wrapper?: string; parent?: ts.JsxOpeningLikeElement };

/** 호출부의 표시 전용 리터럴을 유지한다. 식, 주소, 사용자 문구, 클릭 콜백은 복사하지 않는다. */
function presentation(tag?: ts.JsxOpeningLikeElement) {
  const props: Record<string, string> = {};
  for (const attr of tag?.attributes.properties ?? []) {
    if (!ts.isJsxAttribute(attr) || !attr.initializer || !ts.isStringLiteral(attr.initializer)) continue;
    const name = attr.name.getText();
    if (!/^(className|mode|viewMode|presentation|variant|size|layout|orientation|itemIdAttribute)$/.test(name)) continue;
    const value = attr.initializer.text;
    if (/^[\w ()%:./\[\]-]{1,200}$/.test(value) && !/url\s*\(|:\/\//i.test(value)) props[name] = value;
  }
  return props;
}

/** 실제 호출의 map 안쪽에 있는 JSX와 목록을 감싸는 원본 컴포넌트 호출을 함께 찾는다. */
function repetitions(board: SourceBoard, program: ts.Program, root: string) {
  const repeated = new Map<string, Repeat>();
  for (const parent of board.graph.components) {
    if (!parent.calls.some(c => c.childId)) continue;
    const file = program.getSourceFile(resolve(root, parent.source.file));
    if (!file) continue;
    const calls = new Map(parent.calls.filter(c => c.childId).map(c =>
      [file.getPositionOfLineAndCharacter(c.source.line - 1, c.source.column - 1), c.childId!]));
    function walk(node: ts.Node) {
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const id = calls.get(node.getStart(file));
        if (id) {
          const map = ts.findAncestor(node, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
            && ["map", "flatMap"].includes(n.expression.name.text));
          if (map && ts.isJsxExpression(map.parent)) {
            const container = map.parent.parent;
            const tag = ts.isJsxElement(container) ? container.openingElement : undefined;
            const wrapper = tag && calls.get(tag.getStart(file));
            if (wrapper || !repeated.has(id)) repeated.set(id, { wrapper, item: node, parent: tag });
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(file);
  }
  return repeated;
}

/** 앱 진입 파일에서 직접 불러오는 로컬 전역 CSS만 복구한다. 경로 밖 파일과 CSS 모듈은 제외한다. */
function styles(root: string, app: string, sources: ts.SourceFile[]) {
  const css = new Set<string>();
  for (const source of sources) {
    if (!projectFile(app, source.fileName) ||
      !(/\bcreateRoot\s*\(/.test(source.text) || /^(src\/)?main\.[jt]sx?$/.test(relative(app, source.fileName)))) continue;
    for (const item of source.statements) {
      if (!ts.isImportDeclaration(item) || item.importClause || !ts.isStringLiteral(item.moduleSpecifier)) continue;
      const name = item.moduleSpecifier.text;
      if (!/^\.\.?\/[^?#]+\.css$/i.test(name)) continue;
      const path = resolve(dirname(source.fileName), name);
      if (existsSync(path) && projectFile(root, realpathSync(path))) css.add(relative(root, path).split(sep).join("/"));
    }
  }
  return [...css];
}

/** 소스 위치와 모듈 export가 모두 확인된 원본만 가져온다. AI 응답이나 문자열 표현식은 실행하지 않는다. */
export function sourcePreviewPlans(board: SourceBoard, root: string, app: string, snapshot?: ReadonlyMap<string, string>) {
  const { checker, program, sources } = createProjectCode(root, undefined, app, snapshot);
  const packages = previewPackages(app);
  const css = styles(root, app, sources);
  const repeated = repetitions(board, program, root);
  const exports = new Map<string, Export>();
  for (const c of board.graph.components) {
    const file = program.getSourceFile(resolve(root, c.source.file));
    if (!file || !projectFile(root, realpathSync(file.fileName))) continue;
    const symbol = checker.getSymbolAtLocation(file);
    if (!symbol) continue;
    for (const e of checker.getExportsOfModule(symbol)) {
      const local = e.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(e) : e;
      const fn = functionNode(local.valueDeclaration);
      if (!fn || fn.getSourceFile() !== file || fn.getStart(file) !== file.getPositionOfLineAndCharacter(c.source.line - 1, c.source.column - 1)) continue;
      exports.set(c.id, { component: { file: c.source.file, exportName: e.name }, fn });
    }
  }
  const plans: Candidate[] = [];
  const components = new Map(board.graph.components.map(c => [c.id, c]));
  const readCache = new Map<string, PreviewRead[]>();
  function readsFor(id: string) {
    if (!readCache.has(id)) {
      const ref = exports.get(id);
      readCache.set(id, ref ? previewReads(checker, ref.fn) : []);
    }
    return readCache.get(id)!;
  }
  // 조건 없이 연결된 자식만 순회한다. 같은 목록의 반복 행과 순환 호출은 선언별로 한 번만 준비한다.
  function pageReads(component: Component) {
    const seen = new Set([component.id]);
    for (const id of seen) {
      for (const call of components.get(id)?.calls ?? []) {
        if (call.childId && !call.guards?.length) seen.add(call.childId);
      }
    }
    return [...seen].flatMap(readsFor);
  }
  function collect(c: Component, page?: SourceBoard["pages"][number]) {
    const ref = exports.get(c.id);
    if (!ref) return;
    const input = sampleInputs(checker, ref.fn);
    if (!input) return;
    const pattern = page?.path || "/";
    const entry = pattern.replace(/:([\w-]+)\??/g, (_, key) => /date$/i.test(key) ? "2026-01-01" : "1").replace(/\*/g, "example");
    // 로그인과 리디렉션은 재현하지 않는다. 독립 실행 가능한 본문과 레이아웃만 부분 렌더로 제공한다.
    let dataRouter = false;
    const layouts = (page?.layouts ?? []).flatMap(id => {
      const layout = exports.get(id);
      if (!layout || /<Navigate\b|\bredirect\s*\(/.test(layout.fn.getText())) return [];
      if (/<ScrollRestoration\b|\buse(?:Navigation|Matches|LoaderData)\s*\(/.test(layout.fn.getText())) dataRouter = true;
      return /<Outlet\b/.test(layout.fn.getText()) && !layout.fn.parameters.length
        ? [layout.component] : [];
    });
    const reads = page ? pageReads(c) : [];
    const plan: PreviewPlan = {
      targetId: c.id, component: ref.component, styles: css, fixtures: [], stores: [], steps: [], evidence: [],
      document: { lang: null, htmlClass: null, bodyClass: null },
      callbacks: input.callbacks, propsJson: JSON.stringify(input.props), providers: [],
      router: packages.some(p => p.startsWith("react-router")) ? { mode: dataRouter ? "data" : page ? "memory" : "tree", entry, pattern, loaderDataJson: null } : null,
      queryClient: packages.includes("@tanstack/react-query") ? { seeds: [] } : null,
      expect: { visible: page ? [] : ["#root > :first-child"], hidden: [], text: [] },
    };
    const props = [...Object.keys(input.props), ...input.callbacks];
    const image: BoardImage = { component: c.id, page: page?.id, title: c.name, props,
      kind: props.length ? "example" : "preview" };
    if (page && entry !== pattern) {
      image.kind = "example";
      image.variant = "예시 경로 · " + entry;
    }
    if (page && reads.length) {
      const names = [...new Set(reads.map(r => r.name))].join(", ");
      const sample = { ...image, kind: "example" as const, variant: names + " · 조회 예시" };
      plans.push({ plan, image: sample, priority: 1, reads, layouts });
      if (reads.some(r => r.empty)) plans.push({ plan, image: { ...sample, variant: names + " · 빈 목록" },
        priority: 2, reads, layouts, emptyReads: true });
      return;
    }
    const repeat = repeated.get(c.id);
    const wrapper = exports.get(repeat?.wrapper ?? "");
    const outer = wrapper && sampleInputs(checker, wrapper.fn, true);
    if (!page && wrapper && outer && props.length) {
      const literals = presentation(repeat?.item);
      plan.propsJson = JSON.stringify({ ...input.props, ...literals });
      plan.providers.push({ ...wrapper.component, kind: "provider",
        propsJson: JSON.stringify({ ...outer.props, ...presentation(repeat?.parent) }) });
      image.variant = "목록 · 예시 2개";
      plans.push({ plan, image, priority: 0, second: JSON.stringify({ ...input.alternate, ...literals }) });
    } else if (input.hasList) {
      const priority = page ? 1 : 3;
      plans.push({ plan, layouts, image: { ...image, variant: "배열 입력 · 예시 2개" }, priority },
        { layouts, plan: { ...plan, propsJson: JSON.stringify(input.empty) }, image: { ...image, variant: "빈 배열 입력" }, priority });
      input.variants.forEach((variant, i) => plans.push({
        layouts, plan: { ...plan, propsJson: JSON.stringify({ ...input.props, ...variant }) },
        image: { ...image, variant: "추가 항목 유형 " + (i + 1) }, priority,
      }));
    } else if (page || repeated.has(c.id) || board.actions?.some(a => a.kind === "open" && a.target === c.name)) {
      const data = board.facts.some(f => f.component === c.id && ["query", "api", "store"].includes(f.kind));
      plans.push({ plan, layouts, image, priority: page && !data && !page.path.includes(":") ? 2 : 4 });
    }
  }
  for (const c of board.graph.components) {
    const pages = board.pages.filter(p => p.roots.includes(c.id) && !p.redirect);
    if (pages.length) pages.forEach(page => collect(c, page));
    else if (repeated.has(c.id) || board.actions?.some(a => a.kind === "open" && a.target === c.name)) collect(c);
  }
  return plans.sort((a, b) => a.priority - b.priority);
}

/** 앱 설정 코드를 실행하지 않고 TS가 사용한 단일 디렉터리 별칭만 프로젝트 내부에서 복원한다. */
function previewAliases(root: string, app: string, snapshot?: ReadonlyMap<string, string>) {
  const options = compilerOptions(app, Array.from(snapshot?.keys() ?? [], file => resolve(root, file)));
  const base = options?.baseUrl ?? app;
  return Object.entries(options?.paths ?? {}).flatMap(([pattern, paths]) => {
    if (!/^[#@~a-zA-Z][\w@~#/-]*\/\*$/.test(pattern) || paths.length !== 1 || !paths[0].endsWith("/*")) return [];
    const find = pattern.slice(0, -2);
    if (/^(react|react-dom|react-router|react-router-dom|vite)(\/|$)/.test(find)) return [];
    const target = resolve(base, paths[0].slice(0, -2));
    if (!projectFile(root, target) || !existsSync(target)) return [];
    const replacement = realpathSync(target);
    return projectFile(root, replacement) ? [{ find, replacement }] : [];
  }).sort((a, b) => b.find.length - a.find.length);
}

/** 별도 Vite·브라우저에서만 실행한다. 차단된 조회나 렌더 오류가 있는 이미지는 보드에 연결하지 않는다. */
export async function renderSourcePreviews(board: SourceBoard, root: string, app: string, output: string, limit: number,
  privacy = privacySettingsSchema.parse({}), snapshot?: ReadonlyMap<string, string>) {
  const entries = previewEntries(app), packages = previewPackages(app);
  const plans = sourcePreviewPlans(board, root, app, snapshot);
  // 예산이 지정되면 모든 페이지의 첫 화면을 먼저 시도하고 상태 변형과 반복 항목을 뒤에 배정한다.
  const first = new Set<string>();
  for (const c of plans) if (c.image.page && !first.has(c.image.page)) {
    first.add(c.image.page);
    c.priority = -2;
  }
  plans.sort((a, b) => a.priority - b.priority);
  const batch = plans.slice(0, Math.max(0, limit));
  for (const page of board.pages) if (!page.redirect && !first.has(page.id)) {
    board.images.push({ page: page.id, title: page.name, kind: "preview", status: page.roots.length ? "prerequisite" : "structure",
      reason: page.roots.length ? "페이지 export 또는 필수 Props 타입 미확인" : "원본 페이지 선언 미확인" });
  }
  for (const c of plans.slice(batch.length)) board.images.push({...c.image, status: "unattempted", reason: "사용자가 지정한 미리보기 한도 도달"});
  if (!batch.length) {
    board.notes.push("원본 export와 필수 Props를 함께 확인할 수 없어 미리보기를 생략했습니다.");
    return;
  }
  if (plans.length > limit) board.notes.push("원본 미리보기 " + batch.length + "개 시도 · 나머지는 소스 구조로 표시합니다.");
  const network = networkSettingsSchema.parse({});
  await mkdir(resolve(output, "captures"), { recursive: true });
  // 가상 진입 모듈을 Vite의 의존성 스캔보다 늦게 등록해도 React와 렌더러는 같은 인스턴스를 쓴다.
  entries.plugin.config = () => ({ resolve: { alias: previewAliases(root, app, snapshot), dedupe: ["react", "react-dom"] }, optimizeDeps: { include: [...packages, "react/jsx-runtime", "react/jsx-dev-runtime"] } });
  const scratch = await mkdtemp(resolve(tmpdir(), "storyboard-preview-"));
  let server: Awaited<ReturnType<typeof startProjectServer>> | undefined;
  let browser: Awaited<ReturnType<typeof openPreviewBrowser>> | undefined;
  try {
    await mkdir(resolve(scratch, "captures"));
    server = await startProjectServer(app, [entries.plugin, sourceStyles(snapshot ?? new Map()), previewReadPlugin(batch.flatMap(c => c.reads ?? []))], root, 0, true, false, true);
    browser = await openPreviewBrowser(root, { width: 390, height: 844 }, readinessSettingsSchema.parse({}),
      privacy, app, 2);
    // 브라우저 큐에 두 컨텍스트만 동시에 할당하고 이미지 순서는 계획 순서로 고정한다.
    const active = browser;
    const origin = server.url;
    const render = async ({ plan, image, second, reads, layouts, emptyReads }: Candidate, index: number) => {
      try {
        const values = Object.fromEntries((reads ?? []).map(r => [r.id, emptyReads ? r.empty ?? r.full : r.full]));
        const entry = entries.register(renderPreviewModule(plan, packages, root, app, second, { layouts: layouts ?? [], values }));
        const url = new URL(entry.documentPath, origin);
        const result = await active.capture(url, entry.modulePath, plan, network, scratch, "source-" + index);
        if (result.network?.blocked.some(r => r.read || ["fetch", "xhr"].includes(r.resourceType ?? ""))) {
          image.status = "prerequisite";
          image.reason = "데이터 요청이 차단되어 원본 내용을 확인할 수 없습니다.";
        } else if (!result.frame || result.network?.renderFailures?.length) {
          image.status = "failed";
          image.reason = "원본 화면 준비 실패 · 필요한 Provider, 스타일 및 Props를 확인하세요.";
        } else {
          const file = result.frame.capture.file;
          await copyFile(resolve(scratch, file), resolve(output, file), constants.COPYFILE_EXCL);
          image.file = file;
          const page = board.pages.find(p => p.id === image.page);
          if (page && page.layouts.length > (layouts?.length ?? 0)) image.reason = "일부 상위 레이아웃을 구성할 수 없어 페이지 본문만 표시합니다.";
          else if (result.frame.visual?.status === "partial") image.reason = "이미지 또는 글꼴 등 일부 리소스 준비 미확인";
          else if (page && page.roots.length > 1) image.reason = "여러 페이지 루트 중 하나만 표시합니다.";
          image.status = !page || image.reason ? "partial" : image.kind === "example" ? "example" : "original";
        }
      } catch {
        image.status = "failed";
        image.reason = "원본 모듈을 불러오거나 미리보기를 저장할 수 없습니다.";
      }
    };
    await Promise.all(batch.map(render));
    board.images.push(...batch.map(c => c.image));
  } catch {
    for (const { image } of batch) board.images.push(image.status ? image : {...image, status: "failed",
      reason: "격리 Vite 또는 브라우저 실행 실패 · 설치 환경을 확인하세요."});
  } finally {
    await Promise.allSettled([browser?.close(), server?.close()]);
    await rm(scratch, { recursive: true, force: true });
  }
}
