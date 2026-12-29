import { relative, sep } from "node:path";
import ts from "typescript";
import { projectFile, resolveDeclaration } from "./project-code.js";

type RoleCondition = { role: string; file: string; line: number };

/** 비교식이 참이어야 메뉴가 표시되는 경우만 수집한다. 선언 위치는 남기고 인증 정보나 식 전체는 저장하지 않는다. */
function conditions(root: string, checker: ts.TypeChecker, node: ts.Expression, positive = true, depth = 0): RoleCondition[] {
  if (depth > 8) return [];
  const follow = (value: ts.Expression, branch = positive) => conditions(root, checker, value, branch, depth + 1);
  if (ts.isParenthesizedExpression(node)) return follow(node.expression);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return follow(node.operand, !positive);
  if (ts.isIdentifier(node)) {
    const decl = resolveDeclaration(checker, node);
    return decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const && decl.initializer &&
      projectFile(root, decl.getSourceFile().fileName) ? follow(decl.initializer) : [];
  }
  if (!ts.isBinaryExpression(node)) return [];
  const op = node.operatorToken.kind;
  if (op === (positive ? ts.SyntaxKind.AmpersandAmpersandToken : ts.SyntaxKind.BarBarToken))
    return [...follow(node.left), ...follow(node.right)];
  if (op !== (positive ? ts.SyntaxKind.EqualsEqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsEqualsToken)) return [];
  const [value, key] = ts.isStringLiteralLike(node.left) ? [node.left, node.right] : [node.right, node.left];
  if (!ts.isStringLiteralLike(value) || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value.text) ||
      !ts.isPropertyAccessExpression(key) || key.name.text !== "role") return [];
  // ARIA role이나 임의의 데이터 필드까지 권한 조건으로 해석하지 않는다.
  const subject = key.expression;
  const name = ts.isIdentifier(subject) ? subject.text : ts.isPropertyAccessExpression(subject) ? subject.name.text : "";
  if (!/^(?:(?:current|loggedIn|auth|active)?(?:user|member|account)|me|viewer|profile|session|auth)$/i.test(name)) return [];
  const source = node.getSourceFile();
  return [{ role: value.text, file: relative(root, source.fileName).split(sep).join("/"),
    line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 }];
}

/** JSX에서 링크나 이동 콜백을 감싼 분기를 찾는다. 이 결과는 메뉴 조건의 근거이며 서버 접근 가능 여부를 보장하지 않는다. */
export function navigationRoles(root: string, checker: ts.TypeChecker, site: ts.Node) {
  const found: RoleCondition[] = [];
  for (let node = site; node.parent; node = node.parent) {
    const parent = node.parent;
    if (ts.isFunctionLike(parent) && !ts.isArrowFunction(parent) && !ts.isFunctionExpression(parent)) break;
    if (ts.isConditionalExpression(parent) && node !== parent.condition)
      found.push(...conditions(root, checker, parent.condition, node === parent.whenTrue));
    if (ts.isBinaryExpression(parent) && node === parent.right) {
      const op = parent.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken)
        found.push(...conditions(root, checker, parent.left, op === ts.SyntaxKind.AmpersandAmpersandToken));
    }
  }
  return found;
}
