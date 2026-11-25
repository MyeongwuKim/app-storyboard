import { analyzeCalls } from "./call-graph.js";
import { createProjectCode, projectFile, sourceLocation } from "./project-code.js";
import { resolveHookHandler } from "./state-calls.js";
import { isLiteralStateAction, renderRisk, singleCall } from "./safe-actions.js";
import { integrationCall } from "./integration-calls.js";
import ts from "typescript";
import type { captureElements } from "./capture-elements.js";

/** 캡처 요소를 분석한다. 원본을 찾지 못해도 요소와 탐색 사유는 결과에 남긴다. */
export function createElementAnalyzer(root: string, isKnownRoute: (url: URL) => boolean) {
  let project: ReturnType<typeof createProjectCode> | undefined;
  let risk: string | undefined;
  let checked = false;

  return (elements: Awaited<ReturnType<typeof captureElements>>, url: URL) => elements.map(({ token, candidate, blocked, nativeButton, offscreen, ...element }) => {
    if (!token) return { ...element, reason: "Element is not instrumented.", action: undefined };
    project ??= createProjectCode(root);
    const mapping = project.lookup(token);
    if (!mapping) return { ...element, reason: "Instrumented source could not be verified.", action: undefined };
    const resolved = mapping.handler ? undefined : resolveHookHandler(project.checker, mapping.handlerDeclaration);
    const origin = resolved && projectFile(root, resolved.hook.getSourceFile().fileName) &&
      projectFile(root, resolved.handler.getSourceFile().fileName) ? resolved : undefined;
    const fn = origin?.handler ?? (mapping.handler ? mapping.function : undefined);
    const graph = fn ? analyzeCalls(root, project.checker, fn, origin) : undefined;
    const call = fn && singleCall(fn);
    const navigation = nativeButton && call && integrationCall(project.checker, call.expression)?.kind === "router";
    const argument = call?.arguments[0];
    const potential = navigation && argument && call.arguments.length === 1 && ts.isStringLiteralLike(argument) &&
      argument.text.startsWith("/") && !argument.text.startsWith("//") ? URL.parse(argument.text, url) : undefined;
    const expectedUrl = potential && potential.origin === url.origin && potential.href !== url.href &&
      isKnownRoute(potential) ? potential.href : undefined;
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
    return { ...element, source: mapping.source, handler: fn ? sourceLocation(root, fn) : undefined,
      callGraph: graph, skip, action: skip ? undefined : { id: element.id, token, expectedUrl } };
  });
}
