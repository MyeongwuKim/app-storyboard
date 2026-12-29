import ts from "typescript";
import { resolveDeclaration } from "./project-code.js";
import { importedName, stateTimer } from "./state-calls.js";

function accessPath(expression: ts.Node): string[] {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) return [...accessPath(expression.expression), expression.name.text];
  return [];
}

/** 알려진 라우터와 브라우저 API, 네이티브 브리지를 호출부에서 구분한다. */
export function integrationCall(checker: ts.TypeChecker, expression: ts.Expression) {
  const declaration = resolveDeclaration(checker, expression);
  if (declaration && ts.isBindingElement(declaration) && ts.isArrayBindingPattern(declaration.parent) &&
      declaration.parent.elements[1] === declaration) {
    const variable = declaration.parent.parent;
    if (ts.isVariableDeclaration(variable) && variable.initializer && ts.isCallExpression(variable.initializer) &&
        importedName(checker, variable.initializer.expression, ["react-router", "react-router-dom"]) === "useSearchParams") {
      return { kind: "state-update", reason: "React Router query state." } as const;
    }
  }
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
  if (isGlobal && base === "setTimeout" && !member.length && ts.isCallExpression(expression.parent) &&
      ts.isBinaryExpression(expression.parent.parent) && expression.parent.parent.right === expression.parent &&
      stateTimer(checker, expression.parent.parent)) {
    return { kind: "function", reason: "Schedules a checked local UI state update." } as const;
  }
  if (isGlobal && (base === "clearTimeout" && !member.length || base === "window" && member.join(".") === "clearTimeout")) {
    return { kind: "function", reason: "Cancels a timer in the current browser context." } as const;
  }
  if (isGlobal && (base === "Array" && member.join(".") === "from" ||
      base === "URL" && ["createObjectURL", "revokeObjectURL"].includes(member.join(".")))) {
    return { kind: "function", reason: "Creates or processes local browser data without a network request." } as const;
  }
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
