import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { routeLocation } from "./router-location.js";

const roles = new Set(["button", "link", "tab", "menuitem", "radio", "checkbox", "switch", "option"]);
const sensitive =
  /(?:auth|sign[ -]?(?:in|up|out)|log[ -]?(?:in|out)|password|passcode|secret|cookie|token|credential|session|bearer|api[ _-]?key|otp|delete|purchase|checkout|payment|로그인|로그아웃|비밀번호|인증|삭제|결제|구매|탈퇴)/i;
function label(raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.length > 80 ||
    !/^[-\p{L}\p{M}\p{N} .,·:!?()]+$/u.test(raw) ||
    !/\p{L}/u.test(raw) ||
    sensitive.test(raw) ||
    /\d{5}|[a-zA-Z0-9]{24}/.test(raw)
  )
    return;
  return raw.trim().replace(/ +/g, " ");
}

// 힌트에는 로컬 경로명만 남긴다. 외부 URL과 인증 경로는 이름 단서까지 폐기한다.
function pathOnly(raw: unknown) {
  if (
    typeof raw !== "string" ||
    raw.length > 240 ||
    !/^(?:\/|#\/)/.test(raw) ||
    /[\\%\s@]|\/\/|\.\.|\d{5}|[a-zA-Z0-9]{24}/.test(raw) ||
    sensitive.test(raw)
  )
    return;
  const path = raw.replace(/^\/?#/, "").split(/[?#]/)[0];
  if (/^\/[\p{L}\p{N}_./-]*$/u.test(path)) return new URL(path, "http://localhost").pathname;
}

function inside(root: string, file: string) {
  const part = relative(root, file);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

// 명시적 기록과 자동 검색 모두 프로젝트 밖으로 향하는 링크, 장치 파일, 큰 파일을 열지 않는다.
function localText(root: string, file: string, limit: number) {
  if (!inside(root, file) || realpathSync(file) !== file) throw Error();
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      opened.ino !== stat.ino ||
      opened.dev !== stat.dev ||
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.size > limit
    )
      throw Error();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

type Add = (role: unknown, name: unknown, path?: string) => boolean;
function recordingsFrom(root: string, input: string, add: Add) {
  try {
    if (!input.endsWith(".json")) throw Error();
    const file = resolve(root, input);
    const value = JSON.parse(localText(root, file, 1024 * 1024));
    if (!Array.isArray(value?.actions) || value.actions.length > 5000 || Object.keys(value).length !== 1) throw Error();
    let count = 0;
    for (const item of value.actions) {
      if (!item || typeof item !== "object" || Object.keys(item).some((k) => !["role", "name", "route"].includes(k)))
        continue;
      const route = pathOnly(item.route);
      if (route && add(item.role, item.name, route)) count++;
    }
    return count;
  } catch {
    throw new Error("Invalid local recording. Use a regular project JSON file with an actions array.");
  }
}

const literal = (n?: ts.Node) => (n && ts.isStringLiteralLike(n) ? n.text : undefined);
function receiver(call: ts.CallExpression, method: string) {
  const prop = call.expression;
  return ts.isPropertyAccessExpression(prop) && prop.name.text === method ? prop.expression : undefined;
}
function roleName(call: ts.CallExpression) {
  const [role, options] = call.arguments;
  if (call.arguments.length !== 2 || !options || !ts.isObjectLiteralExpression(options)) return;
  let name: string | undefined;
  for (const prop of options.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return;
    if (prop.name.text === "exact" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) continue;
    if (prop.name.text !== "name" || name !== undefined || !ts.isStringLiteralLike(prop.initializer)) return;
    name = prop.initializer.text;
  }
  return { role: literal(role), name };
}
// 테스트의 리터럴 클릭만 읽는다. 테스트 모듈, 설정, 선택자와 경로를 실행기로 전달하지 않는다.
function inspect(file: string, text: string, add: Add) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  let count = 0;
  type Scope = { page?: string | null; cy?: string | null };
  function visit(node: ts.Node, scope: Scope) {
    if (ts.isFunctionLike(node)) scope = {};
    if (ts.isCallExpression(node)) {
      if (
        receiver(node, "skip") ||
        receiver(node, "fixme") ||
        (ts.isIdentifier(node.expression) && ["xit", "xdescribe", "xtest"].includes(node.expression.text))
      )
        return;
      for (const [client, method] of [
        ["page", "goto"],
        ["cy", "visit"],
      ] as const) {
        const target = receiver(node, method);
        if (target && ts.isIdentifier(target) && target.text === client) {
          const arg = node.arguments[0],
            route = literal(arg);
          const head =
            arg && ts.isTemplateExpression(arg)
              ? arg.head.text
              : arg && ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken
                ? literal(arg.left)
                : undefined;
          // 동적 쿼리에 경로를 추정하지 않는다. 공개 로컬 경로 뒤의 동적 쿼리면 리터럴 역할·이름만 사용한다.
          scope[client] =
            route !== undefined ? (pathOnly(route) ?? null) : head?.includes("?") && pathOnly(head) ? undefined : null;
        }
      }
      const locator = receiver(node, "click");
      if (locator && ts.isCallExpression(locator) && node.arguments.length === 0) {
        const playwright = receiver(locator, "getByRole"),
          cypress = receiver(locator, "findByRole"),
          contains = receiver(locator, "contains");
        const client = playwright ?? cypress ?? contains;
        if (client && ts.isIdentifier(client) && client.text === (playwright ? "page" : "cy")) {
          const path = scope[playwright ? "page" : "cy"];
          const tag = literal(locator.arguments[0]);
          const hint =
            contains && locator.arguments.length === 2
              ? {
                  role: tag === "a" ? "link" : tag === "button" ? "button" : undefined,
                  name: literal(locator.arguments[1]),
                }
              : contains
                ? undefined
                : roleName(locator);
          if (hint && path !== null && add(hint.role, hint.name, path)) count++;
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }
  visit(source, {});
  return count;
}

/** 결정된 안전 후보의 우선순위에만 쓰는 일치 함수와 개수만 반환한다. */
export function runtimeHints(root: string, app: string, recordings?: string, detectE2E = true) {
  const base = realpathSync(root);
  // macOS의 /var 같은 프로젝트 자체의 별칭만 정규화한다. 하위 경로의 링크는 따라가지 않는다.
  const localPath = (input: string) => {
    const absolute = resolve(root, input);
    return inside(resolve(root), absolute) ? resolve(base, relative(resolve(root), absolute)) : absolute;
  };
  const entries = new Set<string>();
  const key = (role: string, name: string, path?: string) => JSON.stringify([role, name, path]);
  const add: Add = (role, raw, path) => {
    const name = label(raw);
    if (typeof role !== "string" || !roles.has(role) || !name) return false;
    entries.add(key(role, name, path));
    return true;
  };
  const stats = {
    files: 0,
    actions: 0,
    recorded: recordings === undefined ? 0 : recordingsFrom(base, localPath(recordings), add),
  };
  if (detectE2E) {
    let remaining = 4 * 1024 * 1024,
      visited = 0;
    const seen = new Set<string>();
    function walk(dir: string, depth: number) {
      if (depth > 6 || !inside(base, dir) || seen.has(dir) || visited >= 4096 || stats.files >= 160 || remaining <= 0)
        return;
      seen.add(dir);
      try {
        if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (++visited > 4096 || stats.files >= 160 || remaining <= 0) return;
          if (
            entry.name.startsWith(".") ||
            /^(?:node_modules|dist|build|coverage|fixtures|snapshots|__snapshots__|test-results)$/.test(entry.name)
          )
            continue;
          const file = join(dir, entry.name);
          if (entry.isDirectory()) walk(file, depth + 1);
          else if (entry.isFile() && /\.(?:spec|test|cy)\.[cm]?[jt]sx?$/i.test(entry.name)) {
            try {
              const text = localText(base, file, Math.min(remaining, 256 * 1024));
              remaining -= Buffer.byteLength(text);
              if (!/playwright|\bcy\s*\.|\bpage\.getByRole/.test(text)) continue;
              stats.actions += inspect(file, text, add);
              stats.files++;
            } catch {
              /* 읽을 수 없는 개별 테스트는 힌트에서 제외한다. */
            }
          }
        }
      } catch {
        /* 테스트 디렉터리가 없는 앱도 지원한다. */
      }
    }
    for (const project of new Set([base, localPath(app)])) {
      for (const dir of ["e2e", "playwright", "cypress/e2e", "cypress/integration", "tests", "test"])
        walk(join(project, dir), 0);
    }
  }
  return {
    stats,
    matches: (role: string, raw: string, url: URL) => {
      const name = label(raw),
        path = routeLocation(url).pathname;
      return (
        !!name &&
        roles.has(role) &&
        !sensitive.test(path) &&
        (entries.has(key(role, name, path)) || entries.has(key(role, name)))
      );
    },
  };
}
