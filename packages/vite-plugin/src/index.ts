import { relative, isAbsolute } from "node:path";
import MagicString from "magic-string";
import ts from "typescript";
import { runtimeEdits, runtimeId, runtimeModule } from "./runtime.js";
import type { Plugin } from "vite";
import { encodeSourceId, sourceAttribute, sourceFingerprint } from "@app-storyboard/core/source-id";

/** 개발 서버의 JSX 원본에 위치 식별자를 삽입한다. 프로덕션 변환에는 참여하지 않는다. */
export function storyboard(projectPath?: string, options: { runtime?: boolean } = {}): Plugin {
  const runtime = options.runtime === true;
  let root: string;
  return {
    name: "vite-plugin-app-storyboard",
    apply: "serve",
    enforce: "pre",
    resolveId(id, _importer, options) {
      if (runtime && !options.ssr && id === runtimeId) return "\0" + runtimeId;
    },
    load(id, options) {
      if (runtime && !options?.ssr && id === "\0" + runtimeId) return runtimeModule;
    },
    configResolved(config) { root = projectPath ?? config.root; },
    transform(code, id, options) {
      if (options?.ssr || !/\.[jt]sx$/.test(id)) return;
      const file = relative(root, id).replaceAll("\\", "/");
      if (isAbsolute(file) || file.startsWith("../") || file.split("/").includes("node_modules")) return;
      const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
      const edit = new MagicString(code);
      const fingerprint = sourceFingerprint(code);
      const probe = runtime ? runtimeEdits(source, edit, fingerprint) : undefined;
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
        if (probe && ts.isFunctionDeclaration(node)) probe.register(node);
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const name = node.tagName.getText(source);
          if (probe && (/^[A-Z]/.test(name) || ts.isPropertyAccessExpression(node.tagName)))
            probe.site(node, encodeSourceId(file, node.getStart(source), fingerprint));
          const existing = node.attributes.properties.some((attr) => ts.isJsxAttribute(attr) && attr.name.getText(source) === sourceAttribute);
          if ((/^[a-z][a-z0-9-]*$/.test(name) || links.has(name)) && !existing) {
            const token = encodeSourceId(file, node.getStart(source), fingerprint);
            probe?.mark(node, token);
            const interaction = node.attributes.properties.some((attr) => ts.isJsxAttribute(attr) &&
              /^(?:onClick|onDoubleClick|onChange|onInput|onSelect|onKeyDown|onSubmit)$/.test(attr.name.getText(source))) &&
              /^[a-z]/.test(name) ? ' data-storyboard-event="true"' : "";
            edit.appendLeft(node.attributes.end, ` ${sourceAttribute}="${token}"${interaction}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      probe?.finish();
      if (edit.hasChanged()) return { code: edit.toString(), map: edit.generateMap({ source: id, includeContent: true, hires: true }) };
    },
  };
}
