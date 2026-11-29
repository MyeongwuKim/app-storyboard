import { relative, isAbsolute } from "node:path";
import MagicString from "magic-string";
import ts from "typescript";
import type { Plugin } from "vite";
import { encodeSourceId, sourceAttribute, sourceFingerprint } from "@app-storyboard/core/source-id";

/** 개발 서버의 JSX 원본에 위치 식별자를 삽입한다. 프로덕션 변환에는 참여하지 않는다. */
export function storyboard(projectPath?: string): Plugin {
  let root: string;
  return {
    name: "vite-plugin-app-storyboard",
    apply: "serve",
    enforce: "pre",
    configResolved(config) { root = projectPath ?? config.root; },
    transform(code, id, options) {
      if (options?.ssr || !/\.[jt]sx$/.test(id)) return;
      const file = relative(root, id).replaceAll("\\", "/");
      if (isAbsolute(file) || file.startsWith("../") || file.split("/").includes("node_modules")) return;
      const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
      const edit = new MagicString(code);
      const fingerprint = sourceFingerprint(code);
      const links = new Set<string>();
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
            !["react-router", "react-router-dom"].includes(statement.moduleSpecifier.text)) continue;
        const named = statement.importClause?.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const binding of named.elements) {
            if (["Link", "NavLink"].includes(binding.propertyName?.text ?? binding.name.text)) links.add(binding.name.text);
          }
        }
      }
      function visit(node: ts.Node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const name = node.tagName.getText(source);
          const existing = node.attributes.properties.some((attr) => ts.isJsxAttribute(attr) && attr.name.getText(source) === sourceAttribute);
          if ((/^[a-z][a-z0-9-]*$/.test(name) || links.has(name)) && !existing) {
            const token = encodeSourceId(file, node.getStart(source), fingerprint);
            edit.appendLeft(node.attributes.end, ` ${sourceAttribute}="${token}"`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (edit.hasChanged()) return { code: edit.toString(), map: edit.generateMap({ source: id, includeContent: true, hires: true }) };
    },
  };
}
