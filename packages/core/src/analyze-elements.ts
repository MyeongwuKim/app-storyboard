import { analyzeCalls } from "./call-graph.js";
import { createProjectCode, projectFile, sourceLocation } from "./project-code.js";
import { resolveHookHandler } from "./state-calls.js";
import { isLiteralStateAction, renderRisk, singleCall } from "./safe-actions.js";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction, createJsxCallbacks } from "./jsx-callbacks.js";
import { dataEffect, hasUnverifiedEffect } from "./data-actions.js";
import { sourceAttribute } from "./source-id.js";
import ts from "typescript";
import type { captureElements } from "./capture-elements.js";

/** 캡처 요소를 분석한다. 원본을 찾지 못해도 요소와 탐색 사유는 결과에 남긴다. */
export function createElementAnalyzer(root: string, navigateTo: (path: string, current: URL) => URL | undefined, appDirectory = root) {
  let project: ReturnType<typeof createProjectCode> | undefined;
  let risk: string | undefined;
  let checked = false;
  let resolveCallback: ReturnType<typeof createJsxCallbacks> | undefined;
  const graphs = new Map<string, { graph: ReturnType<typeof analyzeCalls>; blocked: boolean }>();

  return (elements: Awaited<ReturnType<typeof captureElements>>, url: URL, data = false) => elements.map(({
    token, candidate, blocked, nativeButton, offscreen, dataControl, branch, ancestors, ...element
  }) => {
    if (!token) return { ...element, reason: "Element is not instrumented.", action: undefined };
    project ??= createProjectCode(root, undefined, appDirectory);
    const mapping = project.lookup(token);
    if (!mapping) return { ...element, directBlocked: Boolean(element.href) || element.directBlocked,
      reason: "Instrumented source could not be verified.", action: undefined };
    const resolved = mapping.handler ? undefined : resolveHookHandler(project.checker, mapping.handlerDeclaration);
    const origin = resolved && projectFile(root, resolved.hook.getSourceFile().fileName) &&
      projectFile(root, resolved.handler.getSourceFile().fileName) ? resolved : undefined;
    const rendered = ancestors.flatMap((id) => project!.lookup(id) ?? []);
    resolveCallback ??= createJsxCallbacks(project.checker, project.sources);
    const tags = new Set(rendered.map(({ tag }) => tag));
    const resolve = (expression: ts.Node) => {
      const fn = resolveCallback!(expression, tags);
      return fn && projectFile(root, fn.getSourceFile().fileName) ? fn : undefined;
    };
    const handler = origin?.handler ?? (mapping.expression && (callbackFunction(project.checker, mapping.expression) ?? resolve(mapping.expression)));
    const fn = handler && projectFile(root, handler.getSourceFile().fileName) ? handler : undefined;
    const graphKey = JSON.stringify([token, ancestors]);
    let analyzed = graphs.get(graphKey);
    if (fn && !analyzed) {
      let blocked = false;
      const graph = analyzeCalls(root, project.checker, fn, origin, { resolve,
        inspect: (node) => { blocked ||= hasUnverifiedEffect(node); } });
      analyzed = { graph, blocked };
      graphs.set(graphKey, analyzed);
    }
    const call = fn && singleCall(fn);
    const navigation = nativeButton && call && integrationCall(project.checker, call.expression)?.kind === "router";
    const argument = call?.arguments[0];
    const potential = navigation && argument && call.arguments.length === 1 && ts.isStringLiteralLike(argument)
      ? navigateTo(argument.text, url) : undefined;
    const expectedUrl = potential && potential.href !== url.href ? potential.href : undefined;
    let skip = blocked;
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
      ts.isJsxSpreadAttribute(attribute) || ts.isJsxAttribute(attribute) && !(
        attribute.name.getText() === "onClick" && own) && /^on(?:Click|DoubleClick|Mouse|Pointer|Focus|Blur|Touch|AuxClick|ContextMenu)/.test(attribute.name.getText()));
    const dataAction = data && dataControl && !analyzed?.blocked && !unsafePointerEvent(mapping.tag, true) &&
      !rendered.some(({ tag }) => unsafePointerEvent(tag, false))
      ? dataEffect(analyzed?.graph) : undefined;
    return { ...element, directBlocked: element.directBlocked || Boolean(element.href && mapping.customLink) || undefined,
      sourceSelector: element.bounds ? `[${sourceAttribute}="${token}"]:visible` : undefined,
      source: mapping.source, handler: fn ? sourceLocation(root, fn) : undefined,
      callGraph: analyzed?.graph, skip: dataAction ? undefined : skip,
      action: dataAction ? { id: element.id, token, expectedUrl, dataAction, branch } : skip ? undefined : { id: element.id, token, expectedUrl } };
  });
}
