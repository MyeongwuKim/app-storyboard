import ts from "typescript";
import { resolveDeclaration } from "./project-code.js";
import { importedName } from "./state-calls.js";

function accessPath(expression: ts.Node): string[] {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) return [...accessPath(expression.expression), expression.name.text];
  return [];
}

/** 알려진 라우터와 브라우저 API, 네이티브 브리지를 호출부에서 구분한다. */
export function integrationCall(checker: ts.TypeChecker, expression: ts.Expression) {
  const declaration = resolveDeclaration(checker, expression);
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
      ts.isCallExpression(declaration.initializer) &&
      importedName(checker, declaration.initializer.expression, ["react-router", "react-router-dom"]) === "useNavigate") {
    return { kind: "router", reason: "React Router navigation boundary." } as const;
  }

  const path = accessPath(expression);
  const [base, ...member] = path;
  const root = ts.isPropertyAccessExpression(expression) ? expression.getFirstToken() : expression;
  const baseSymbol = root && resolveDeclaration(checker, root);
  const isGlobal = !baseSymbol || baseSymbol.getSourceFile().hasNoDefaultLib;
  const native = base === "window" ? member : path;
  if (isGlobal && native.at(-1) === "postMessage" &&
      (native[0] === "ReactNativeWebView" || (native[0] === "webkit" && native[1] === "messageHandlers"))) {
    return { kind: "bridge", reason: "Native WebView implementation is outside the project." } as const;
  }
  if (isGlobal && (["fetch", "XMLHttpRequest"].includes(base) || (["window", "globalThis"].includes(base) && member[0] === "fetch")) ||
      importedName(checker, expression, ["axios"])) {
    return { kind: "api", reason: "HTTP request boundary." } as const;
  }
}
