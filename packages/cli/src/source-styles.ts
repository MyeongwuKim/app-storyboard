import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { compile } from "tailwindcss";
import type { Plugin } from "vite";

/** Tailwind 4의 테마와 유틸리티만 도구의 컴파일러로 복원한다. 대상의 JS 플러그인이나 설정은 로드하지 않는다. */
export function sourceStyles(snapshot: ReadonlyMap<string, string>): Plugin {
  let candidates: string[] | undefined;
  return {
    name: "storyboard:source-styles", enforce: "pre",
    async transform(css, id) {
      if (/\.(?:sass|scss|less|styl|stylus|sss|sugarss)(?:\?|$)/i.test(id) ||
          /\.css(?:\?|$)/i.test(id) && /@(?:import|use)[^;]*\.(?:sass|scss|less|styl|stylus|sss|sugarss)\b/i.test(css)) {
        throw new Error("Source previews cannot run project CSS preprocessors.");
      }
      if (!/\.css(?:\?|$)/.test(id) || !/@import\s+["']tailwindcss["']/.test(css)) return;
      const require = createRequire(import.meta.url);
      const [theme, reset] = await Promise.all(["theme", "preflight"].map(name =>
        readFile(require.resolve("tailwindcss/" + name + ".css"), "utf8")));
      // CSS 내의 나머지 로컬 import와 에셋 경로는 Vite에서 해석한다.
      const base = css.replace(/@import\s+["']tailwindcss["'][^;]*;/, "")
        .replace(/@(?:config|plugin|source)\s+[^;]+;/g, "");
      const rules = base.match(/@theme[^{}]*\{[^{}]*\}/g) ?? [];
      const compiler = await compile("@layer theme, base, components, utilities; @layer theme {" + theme +
        "} @layer base {" + reset + "}" + rules.join("\n") + "@layer utilities { @tailwind utilities; }");
      candidates ??= [...new Set([...snapshot.values()].flatMap(code =>
        code.match(/[\w!@./:%#[\]()-]+/g)?.filter(s => s.length < 180 && !s.includes("url(")) ?? []))];
      return base + "\n" + compiler.build(candidates);
    },
  };
}
