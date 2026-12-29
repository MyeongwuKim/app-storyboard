import { analyzeCalls } from "./call-graph.js";
import { backdropOnly, createAncestorEvents } from "./ancestor-events.js";
import { createProjectCode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName, reducerDispatch, resolveHookHandler, unverifiedReducer } from "./state-calls.js";
import { isLiteralStateAction, readOnlyReceiver, renderRisk, singleCall } from "./safe-actions.js";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction, createJsxCallbacks } from "./jsx-callbacks.js";
import { dataEffect, hasUnverifiedEffect } from "./data-actions.js";
import { decodeSourceId, encodeSourceId, sourceAttribute } from "./source-id.js";
import { componentGraph } from "./component-graph.js";
import ts from "typescript";
import type { captureElements } from "./capture-elements.js";
import type { RenderedComponents, Screen } from "./result.js";

/** 캡처 요소를 분석한다. 원본을 찾지 못해도 요소와 탐색 사유는 결과에 남긴다. */
export function createElementAnalyzer(root: string, navigateTo: (path: string, current: URL) => URL | undefined, appDirectory = root,
    project?: ReturnType<typeof createProjectCode>) {
  let risk: string | undefined;
  let checked = false;
  let resolveCallback: ReturnType<typeof createJsxCallbacks> | undefined;
  let benignSpread: ReturnType<typeof createAncestorEvents> | undefined;
  const graphs = new Map<string, { graph: ReturnType<typeof analyzeCalls>; blocked: boolean; delegated: boolean }>();
  const receivers = new Map<ts.VariableDeclaration, boolean>();
  let propNames: Set<string> | undefined;

  function parentLocation(id: string) {
    project ??= createProjectCode(root, undefined, appDirectory);
    const mapping = project.lookup(id);
    if (mapping?.tag.tagName.getText() !== "button") return;
    const { file, line, column } = mapping.source;
    return { file, line, column, snippet: "" };
  }

  const analyze = (elements: Awaited<ReturnType<typeof captureElements>>, url: URL, data = false) => elements.map(({
    hintRole: _hintRole, token, maskedParentToken, probe, candidate, blocked, nativeButton, offscreen, menuItem, dataControl, inputAction, branch, ancestors, ...element
  }) => {
    if (maskedParentToken) return { ...element, source: parentLocation(maskedParentToken),
      reason: "Masked content. Only the parent declaration can be identified.", action: undefined, unverified: "safety" as const };
    if (!token) return { ...element, reason: "Element is not instrumented.", action: undefined, unverified: undefined };
    project ??= createProjectCode(root, undefined, appDirectory);
    const mapping = project.lookup(token);
    if (!mapping) return { ...element, directBlocked: Boolean(element.href) || element.directBlocked,
      reason: "Instrumented source could not be verified.", action: undefined, unverified: "analysis" as const };
    let resolved = mapping.handler ? undefined : resolveHookHandler(project.checker, mapping.handlerDeclaration);
    let unsafeMember = false;
    const expression = mapping.expression;
    if (!resolved && expression && ts.isPropertyAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) && ts.isIdentifier(expression.name)) {
      const variable = resolveDeclaration(project.checker, expression.expression);
      if (variable && ts.isVariableDeclaration(variable)) {
        const member = resolveHookHandler(project.checker, variable, expression.name);
        if (member) {
          if (!receivers.has(variable)) receivers.set(variable, readOnlyReceiver(project.checker, variable, member.hook));
          if (receivers.get(variable)) resolved = member;
          else unsafeMember = true;
        }
      }
    }
    const origin = resolved && projectFile(root, resolved.hook.getSourceFile().fileName) &&
      projectFile(root, resolved.handler.getSourceFile().fileName) ? resolved : undefined;
    const rendered = ancestors.flatMap((id) => project!.lookup(id) ?? []);
    resolveCallback ??= createJsxCallbacks(project.checker, project.sources);
    benignSpread ??= createAncestorEvents(root, project.checker);
    const tags = new Set(rendered.map(({ tag }) => tag));
    const hint = { tag: mapping.tag, name: element.name };
    let delegated = false;
    const resolve = (expression: ts.Node) => {
      let fn = resolveCallback!(expression, tags, hint);
      if (!fn) {
        fn = resolveCallback!.delegated(expression, tags);
        if (fn) delegated = true;
      }
      return fn && projectFile(root, fn.getSourceFile().fileName) ? fn : undefined;
    };
    const bind = (expression: ts.Node) => resolveCallback!.binding(expression, tags, hint);
    const forwarded = mapping.expression && bind(mapping.expression);
    const forwardedHook = forwarded && resolveHookHandler(project.checker, resolveDeclaration(project.checker, forwarded));
    const handler = origin?.handler ?? forwardedHook?.handler ??
      (mapping.expression && (callbackFunction(project.checker, mapping.expression) ?? resolve(mapping.expression)));
    const fn = !unsafeMember && handler && projectFile(root, handler.getSourceFile().fileName) ? handler : undefined;
    const graphKey = JSON.stringify([token, ancestors, element.name]);
    let analyzed = graphs.get(graphKey);
    if (fn && !analyzed) {
      let blocked = false;
      const graph = analyzeCalls(root, project.checker, fn, origin ?? forwardedHook, { resolve, binding: bind,
        inspect: (node) => { blocked ||= hasUnverifiedEffect(project!.checker, node); } });
      analyzed = { graph, blocked: blocked || delegated, delegated };
      graphs.set(graphKey, analyzed);
    }
    // onClick={dispatch}는 React 이벤트 자체를 받는다. 임의의 인자를 만들어 호출로 재구성하지 않는다.
    const direct = forwarded ?? expression;
    if (!analyzed && direct && ts.isIdentifier(direct) && projectFile(root, direct.getSourceFile().fileName) &&
        reducerDispatch(project.checker, resolveDeclaration(project.checker, direct))) {
      const node = { id: "call-1", name: direct.text, kind: "state-update" as const,
        source: sourceLocation(root, direct), reason: unverifiedReducer };
      analyzed = { graph: { entryId: node.id, nodes: [node], edges: [] }, blocked: true, delegated: false };
      graphs.set(graphKey, analyzed);
    }
    // 반환 객체가 변경됐으면 링크의 목적지가 있어도 해당 콜백은 재생하지 않는다.
    if (unsafeMember) {
      const reason = "The hook result may have been modified.";
      return { ...element, source: mapping.source, reason, skip: reason, unverified: "safety" as const,
        directBlocked: element.href ? true : undefined, action: undefined };
    }
    // 동작이 상태 갱신으로 식별되어도 reducer 자체를 검증하기 전에는 격리 탐색에도 넘기지 않는다.
    if (analyzed?.graph.nodes.some(node => node.kind === "state-update" && node.reason === unverifiedReducer)) {
      return { ...element, source: mapping.source, handler: fn && sourceLocation(root, fn), callGraph: analyzed.graph,
        sourceSelector: element.bounds ? `[${sourceAttribute}="${token}"]:visible` : undefined,
        reason: unverifiedReducer, skip: unverifiedReducer, unverified: "safety" as const,
        directBlocked: element.href ? true : undefined, action: undefined };
    }
    const call = fn && singleCall(fn);
    const navigation = nativeButton && call && integrationCall(project.checker, call.expression)?.kind === "router";
    const argument = call?.arguments[0];
    const options = call?.arguments[1];
    const replace = options && ts.isObjectLiteralExpression(options) && options.properties.length === 1 && options.properties[0];
    const literalOptions = call?.arguments.length === 1 || call?.arguments.length === 2 && replace && ts.isPropertyAssignment(replace) &&
      replace.name.getText() === "replace" && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(replace.initializer.kind);
    const potential = navigation && argument && literalOptions && ts.isStringLiteralLike(argument)
      ? navigateTo(argument.text, url) : undefined;
    const expectedUrl = potential && potential.href !== url.href ? potential.href : undefined;
    let skip = blocked;
    if (!skip && analyzed?.delegated) skip = "A dynamic renderer cannot authorize automatic interaction.";
    if (!skip && navigation && !expectedUrl) skip = "The navigation destination could not be verified.";
    if (!skip && !navigation && !candidate) skip = "No supported safe UI action was identified.";
    if (!skip && !navigation && (!fn || !isLiteralStateAction(project.checker, fn))) {
      skip = "The handler is not a confirmed literal React state update.";
    }
    if (!skip) {
      if (!checked) {
        risk = renderRisk(project.checker, project.sources);
        checked = true;
      }
      skip = risk;
    }
    const unsafePointerEvent = (tag: typeof mapping.tag, own: boolean) => tag.attributes.properties.some((attribute) =>
      ts.isJsxSpreadAttribute(attribute) ? own || !benignSpread!(attribute) : !(
        attribute.name.getText() === "onClick" && (own || backdropOnly(attribute))) && /^on(?:Click|DoubleClick|Mouse|Pointer|Focus|Blur|Touch|AuxClick|ContextMenu)/.test(attribute.name.getText()));
    // 기존 단일 버튼 검증 경로가 막혀도, 실제 JSX 클릭의 호출 그래프와 DOM 경계를 검증한다.
    const explicitClick = mapping.tag.attributes.properties.some((attribute) =>
      ts.isJsxAttribute(attribute) && attribute.name.getText() === "onClick");
    const invalidLiteralRoute = navigation && argument && ts.isStringLiteralLike(argument) && !expectedUrl;
    const enclosingInteraction = rendered.length !== ancestors.length || unsafePointerEvent(mapping.tag, true) ||
      rendered.some(({ tag }) => unsafePointerEvent(tag, false));
    if (enclosingInteraction) skip = "An ancestor interaction cannot be proven safe.";
    // 단일 상태 버튼은 기존 렌더 위험 검사와 로딩 프레임 저장 방식을 계속 사용한다.
    const literalControl = candidate && fn && isLiteralStateAction(project.checker, fn);
    const unsafeInputEvent = (tag: typeof mapping.tag, own: boolean) => tag.attributes.properties.some((attribute) =>
      ts.isJsxSpreadAttribute(attribute) || ts.isJsxAttribute(attribute) && !(
        own && attribute.name.getText() === "onChange") && /^on(?:Change|Input|Submit|Key|Invalid|Select|Drag|Drop)/.test(attribute.name.getText()));
    const inputEffect = inputAction && !enclosingInteraction && !unsafeInputEvent(mapping.tag, true) &&
      !rendered.some(({ tag }) => unsafeInputEvent(tag, false)) && !analyzed?.blocked &&
      !analyzed?.graph.nodes.some(({ kind }) => kind === "api" || kind === "bridge") &&
      dataEffect(analyzed?.graph) === "state" ? inputAction : undefined;
    const dataAction = (data || explicitClick) && !literalControl && !invalidLiteralRoute && dataControl &&
      !analyzed?.blocked && !enclosingInteraction
      ? dataEffect(analyzed?.graph) : undefined;
    const unsafe = analyzed?.graph.nodes.some(({ kind, source }) => kind === "bridge" || kind === "api" &&
      /\bmethod\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i.test(source?.snippet ?? ""));
    return { ...element, directBlocked: element.directBlocked || Boolean(element.href && mapping.customLink) || undefined,
      sourceSelector: element.bounds ? `[${sourceAttribute}="${token}"]:visible` : undefined,
      source: mapping.source, handler: fn ? sourceLocation(root, fn) : undefined,
      callGraph: analyzed?.graph, skip: dataAction || inputEffect ? undefined : inputAction ? "The input handler could not be proven to change only local UI state." : skip,
      unverified: unsafe || (element.href || menuItem) && enclosingInteraction ? "safety" as const : explicitClick || element.href || inputAction ? "analysis" as const : "unsupported" as const,
      action: inputEffect ? { id: element.id, token, dataAction: "state" as const, branch, inputAction: inputEffect } : dataAction ? { id: element.id, token, expectedUrl, dataAction, branch, menuItem } : skip ? undefined : { id: element.id, token, expectedUrl } };
  });
  return Object.assign(analyze, {
    parentLocation,
    /** 조건부 클릭이 비활성인 라우터 링크만 런타임에서 추가로 확인한다. */
    conditionalRouterLink(token?: string) {
      const tag = token && project?.lookup(token)?.tag;
      if (!tag || !project || importedName(project.checker, tag.tagName, ["react-router", "react-router-dom"]) !== "Link") return false;
      const events = tag.attributes.properties.filter(attr => ts.isJsxSpreadAttribute(attr) || /^on[A-Z]/.test(attr.name.getText()));
      const click = events[0];
      if (events.length !== 1 || !ts.isJsxAttribute(click) || click.name.getText() !== "onClick") return false;
      const value = click.initializer;
      return !!value && ts.isJsxExpression(value) && !!value.expression && ts.isConditionalExpression(value.expression);
    },
    /** 동적 spread 키에 사용자 식별자가 들어갈 수 있어 프로젝트 선언과 JSX에서 확인한 이름만 저장한다. */
    publicTree(tree?: RenderedComponents, tokens?: Record<number,string>) {
      if (!tree) return;
      if (!propNames) {
        project ??= createProjectCode(root, undefined, appDirectory);
        const known = new Set(["children"]);
        function collect(node: ts.Node) {
          if (ts.isJsxAttribute(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node) ||
              ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isBindingElement(node)) {
            const name = ts.isBindingElement(node) && node.propertyName || node.name;
            if (ts.isIdentifier(name) || ts.isStringLiteral(name)) known.add(name.text);
          }
          if (ts.isPropertyAccessExpression(node)) known.add(node.name.text);
          ts.forEachChild(node, collect);
        }
        for (const source of project.sources) collect(source);
        propNames = known;
      }
      const known = propNames;
      const positions = new Map<string, RenderedComponents["nodes"][number]["site"]>();
      function site(index: number) {
        const token = tokens?.[index];
        if (!token) return;
        if (!positions.has(token)) {
          const match = project!.lookup(token);
          const s = match?.source;
          positions.set(token, s && {file:s.file, line:s.line, column:s.column});
        }
        return positions.get(token);
      }
      return { ...tree, nodes: tree.nodes.map((item,index) => ({ ...item, site: site(index),
        props: item.props.filter(prop => known.has(prop.name)).map(prop =>
          prop.sharedWith && !known.has(prop.sharedWith) ? { ...prop, sharedWith: undefined } : prop) })) };
    },
    /** 체크포인트에는 원본에서 검증한 표준 식별자만 남기고 그래프 전체는 종료 시 조립한다. */
    checkpointTokens(observed: ReadonlyMap<string, ReadonlySet<string>>) {
      project ??= createProjectCode(root, undefined, appDirectory);
      return Object.fromEntries([...observed].map(([id, tokens]) => [id, [...tokens].flatMap(token => {
        const match = project!.lookup(token);
        const identity = match && decodeSourceId(token);
        return identity ? [encodeSourceId(match.source.file, match.tag.getStart(), identity[2])] : [];
      })]));
    },
    /** 이벤트와 동일한 파일 지문과 타입 검사기로 화면에서 확인된 컴포넌트를 연결한다. */
    componentGraph(screens: readonly Screen[], observed: ReadonlyMap<string, ReadonlySet<string>> = new Map()) {
      if (!project && !observed.size && !screens.some(screen => screen.instances.some(instance =>
        instance.states.some(state => state.elements?.some(element => element.sourceSelector))))) return;
      project ??= createProjectCode(root, undefined, appDirectory);
      return componentGraph(root, project, screens, observed);
    },
  });
}
