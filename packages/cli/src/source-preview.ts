import { constants, existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { SourceBoard, BoardImage } from "@app-storyboard/core/board-model";
import type { PreviewPlan } from "@app-storyboard/core/plan";
import { openPreviewBrowser } from "@app-storyboard/core/preview-capture";
import { createProjectCode, functionNode, projectFile } from "@app-storyboard/core/project-code";
import { networkSettingsSchema, privacySettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { previewEntries, previewPackages, renderPreviewModule } from "./preview-runtime.js";
import { sampleInputs } from "./source-preview-data.js";
import { startProjectServer } from "./runtime.js";

type Component = SourceBoard["graph"]["components"][number];
type Candidate = { plan: PreviewPlan; image: BoardImage; second?: string; priority: number };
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
  function collect(c: Component) {
    const ref = exports.get(c.id);
    if (!ref) return;
    const input = sampleInputs(checker, ref.fn);
    if (!input) return;
    const page = board.pages.find(p => p.roots.includes(c.id) && !p.redirect);
    const entry = page?.path && !/[:*]/.test(page.path) ? page.path : "/";
    const plan: PreviewPlan = {
      targetId: c.id, component: ref.component, styles: css, fixtures: [], stores: [], steps: [], evidence: [],
      document: { lang: null, htmlClass: null, bodyClass: null },
      callbacks: input.callbacks, propsJson: JSON.stringify(input.props), providers: [],
      router: packages.some(p => p.startsWith("react-router")) ? { mode: "tree", entry, pattern: entry, loaderDataJson: null } : null,
      queryClient: packages.includes("@tanstack/react-query") ? { seeds: [] } : null,
      expect: { visible: ["#root > :first-child"], hidden: [], text: [] },
    };
    const props = [...Object.keys(input.props), ...input.callbacks];
    const image: BoardImage = { component: c.id, page: page?.id, title: c.name, props,
      kind: props.length ? "example" : "preview" };
    const repeat = repeated.get(c.id);
    const wrapper = exports.get(repeat?.wrapper ?? "");
    const outer = wrapper && sampleInputs(checker, wrapper.fn, true);
    if (wrapper && outer && props.length) {
      const literals = presentation(repeat?.item);
      plan.propsJson = JSON.stringify({ ...input.props, ...literals });
      plan.providers.push({ ...wrapper.component, kind: "provider",
        propsJson: JSON.stringify({ ...outer.props, ...presentation(repeat?.parent) }) });
      image.variant = "목록 · 예시 2개";
      plans.push({ plan, image, priority: 0, second: JSON.stringify({ ...input.alternate, ...literals }) });
    } else if (input.hasList) {
      const priority = page ? 1 : 3;
      plans.push({ plan, image: { ...image, variant: "배열 입력 · 예시 2개" }, priority },
        { plan: { ...plan, propsJson: JSON.stringify(input.empty) }, image: { ...image, variant: "빈 배열 입력" }, priority });
      input.variants.forEach((variant, i) => plans.push({
        plan: { ...plan, propsJson: JSON.stringify({ ...input.props, ...variant }) },
        image: { ...image, variant: "추가 항목 유형 " + (i + 1) }, priority,
      }));
    } else if (page || repeated.has(c.id) || board.pages.some(p => p.layouts.includes(c.id))) {
      const data = board.facts.some(f => f.component === c.id && ["query", "api", "store"].includes(f.kind));
      plans.push({ plan, image, priority: page && !data && !page.path.includes(":") ? 2 : 4 });
    }
  }
  for (const c of board.graph.components) collect(c);
  return plans.sort((a, b) => a.priority - b.priority);
}

/** 별도 Vite·브라우저에서만 실행한다. 차단된 조회나 렌더 오류가 있는 이미지는 보드에 연결하지 않는다. */
export async function renderSourcePreviews(board: SourceBoard, root: string, app: string, output: string, limit: number,
  privacy = privacySettingsSchema.parse({}), snapshot?: ReadonlyMap<string, string>) {
  if (limit <= 0) return;
  const entries = previewEntries(app), packages = previewPackages(app);
  const plans = sourcePreviewPlans(board, root, app, snapshot);
  const batch = plans.slice(0, limit);
  if (!batch.length) {
    board.notes.push("원본 export와 필수 Props를 함께 확인할 수 없어 미리보기를 생략했습니다.");
    return;
  }
  if (plans.length > limit) board.notes.push("원본 미리보기 " + batch.length + "개 시도 · 나머지는 소스 구조로 표시합니다.");
  const network = networkSettingsSchema.parse({});
  await mkdir(resolve(output, "captures"), { recursive: true });
  // 가상 진입 모듈을 Vite의 의존성 스캔보다 늦게 등록해도 React와 렌더러는 같은 인스턴스를 쓴다.
  entries.plugin.config = () => ({ resolve: { dedupe: ["react", "react-dom"] }, optimizeDeps: { include: packages } });
  const scratch = await mkdtemp(resolve(tmpdir(), "storyboard-preview-"));
  let server: Awaited<ReturnType<typeof startProjectServer>> | undefined;
  let browser: Awaited<ReturnType<typeof openPreviewBrowser>> | undefined;
  try {
    await mkdir(resolve(scratch, "captures"));
    server = await startProjectServer(app, [entries.plugin], root, 0, true);
    browser = await openPreviewBrowser(root, { width: 390, height: 844 }, readinessSettingsSchema.parse({}),
      privacy, app, 2);
    for (const [index, { plan, image, second }] of batch.entries()) {
      try {
        const entry = entries.register(renderPreviewModule(plan, packages, root, app, second));
        const url = new URL(entry.documentPath, server.url);
        const result = await browser.capture(url, entry.modulePath, plan, network, scratch, "source-" + index);
        if (result.network?.blocked.some(r => r.read || ["fetch", "xhr"].includes(r.resourceType ?? ""))) {
          image.reason = "데이터 요청이 차단되어 원본 내용을 확인할 수 없습니다.";
        } else if (!result.frame || result.network?.renderFailures?.length) {
          image.reason = "원본 화면 준비 실패 · 필요한 Provider, 스타일 및 Props를 확인하세요.";
        } else {
          const file = result.frame.capture.file;
          await copyFile(resolve(scratch, file), resolve(output, file), constants.COPYFILE_EXCL);
          image.file = file;
        }
      } catch {
        image.reason = "원본 모듈을 불러오거나 미리보기를 저장할 수 없습니다.";
      }
      board.images.push(image);
    }
  } finally {
    await Promise.allSettled([browser?.close(), server?.close()]);
    await rm(scratch, { recursive: true, force: true });
  }
}
