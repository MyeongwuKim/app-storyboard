import type { Page } from "playwright";
import type { RenderedComponents } from "./result.js";
import { withActiveSurface } from "./active-surface.js";
import { elementSelector } from "./capture-elements.js";
import { sourceAttribute } from "./source-id.js";

// React 내부 구조를 읽을 수 있는 경우에만 현재 커밋의 호스트와 컴포넌트를 관찰한다.
type Fiber = {
  child?: Fiber; sibling?: Fiber; return?: Fiber; tag: number;
  type?: Function | { render?: Function }; stateNode?: Element | { current?: Fiber };
  memoizedProps?: object;
};

/** 캡처 대상 DOM의 렌더 경로를 확인한다. 컴포넌트나 getter를 호출하거나 props 값을 브라우저 밖으로 보내지 않는다. */
export async function observeComponents(page: Page, mask: string, credentials: string[]) {
  return withActiveSurface(page, surface => surface.evaluate(({ visible }, { selector, mask, attribute, credentials }) => {
    const simulations = new Set<"map" | "gps">();
    const tokens = new Set<string>();
    const siteTokens: Record<number,string> = {};
    const nodes: RenderedComponents["nodes"] = [];
    let truncated = false;
    try {
      const roots = new Set<Fiber>();
      const visited = new Set<Fiber>();
      const controls = new Map([...document.querySelectorAll(selector)].map((el, i) => [el, "element-" + (i + 1)]));
      for (const el of document.querySelectorAll("[data-storyboard-simulation]")) {
        if (visible(el)) for (const marker of el.getAttribute("data-storyboard-simulation")!.split(/\s+/)) {
          if (marker === "map" || marker === "gps") simulations.add(marker);
        }
      }
      // React DOM의 호스트 포인터는 이전 렌더를 가리킬 수 있어 루트의 current에서 다시 내려간다.
      for (const el of document.querySelectorAll("[" + attribute + "]")) {
        if (!visible(el) || el.closest(mask)) continue;
        const token = el.getAttribute(attribute)!;
        if (tokens.size < 1000 && /^[\w-]{1,8192}$/.test(token)) tokens.add(token);
        const key = Object.getOwnPropertyNames(el).find(name => name.startsWith("__reactFiber$"));
        if (!key) continue;
        let cur: Fiber | undefined = Object.getOwnPropertyDescriptor(el, key)?.value;
        while (cur && !visited.has(cur) && visited.size < 20000) {
          visited.add(cur);
          if (cur.tag === 3 && cur.stateNode && "current" in cur.stateNode && cur.stateNode.current) {
            roots.add(cur.stateNode.current);
          }
          cur = cur.return;
        }
      }
      const names = new Map<Fiber, string>();
      const parents = new Map<Fiber, Fiber | undefined>();
      const owned = new Map<Fiber, string[]>();
      const stack: [Fiber, Fiber?][] = [...roots].map(root => [root]);
      visited.clear();
      while (stack.length && visited.size < 20000) {
        const [item, parent] = stack.pop()!;
        if (visited.has(item)) continue;
        visited.add(item);
        let owner = parent;
        const type = typeof item.type === "function" ? item.type : item.tag === 11 && item.type ?
          Object.getOwnPropertyDescriptor(item.type, "render")?.value : undefined;
        const name = type && Object.getOwnPropertyDescriptor(type, "name")?.value;
        if (typeof name === "string" && /^[$_\p{L}][$\w\p{L}]{0,99}$/u.test(name) && !credentials.some(value => name.includes(value))) {
          names.set(item, name);
          parents.set(item, parent);
          owner = item;
        }
        const el = item.stateNode;
        if (owner && el instanceof Element && el.hasAttribute(attribute) && visible(el) && !el.closest(mask)) {
          // 활성 DOM에 기여한 경로만 남긴다. 같은 소스에서 생성된 형제도 각각 보존한다.
          for (let node: Fiber | undefined = owner; node && !owned.has(node); node = parents.get(node)) owned.set(node, []);
          const id = controls.get(el);
          if (id && !el.querySelector(mask)) owned.get(owner)!.push(id);
        }
        if (item.sibling) stack.push([item.sibling, parent]);
        if (item.child) stack.push([item.child, owner]);
      }
      truncated = stack.length > 0;
      const indexes = new Map<Fiber, number>();
      const fields = (fiber?: Fiber) => {
        if (!fiber?.memoizedProps) return [];
        const fields = Object.entries(Object.getOwnPropertyDescriptors(fiber.memoizedProps)).filter(([key, desc]) =>
          desc.enumerable && "value" in desc && /^[$_\p{L}][$\w\p{L}-]{0,79}$/u.test(key) &&
          !/token|passw|secret|cookie|authorization|api.?key|credential|session|^key$|^ref$|^data-|[0-9a-f]{20}/i.test(key) &&
          !credentials.some(value => key.includes(value)));
        if (fields.length > 100) truncated = true;
        return fields.slice(0, 100);
      };
      for (const [fiber, name] of names) {
        if (!owned.has(fiber)) continue;
        if (nodes.length >= 500) { truncated = true; break; }
        const parent = parents.get(fiber);
        const above = fields(parent);
        const props = fields(fiber).map(([name, { value }]) => {
          const kind = value === null ? "null" as const : Array.isArray(value) ? "array" as const : typeof value;
          const shared = value !== null && (typeof value === "function" || typeof value === "object") ?
            above.filter(([, desc]) => desc.value === value) : [];
          return { name, kind, sharedWith: shared.length === 1 ? shared[0][0] : undefined };
        });
        indexes.set(fiber, nodes.length);
        // props 참조가 실제로 보존된 경우만 원본 호출점을 조회한다.
        let queryMatches: true | undefined;
        try {
          const hook = (window as Window & {__sbRuntime?: {siteOf?: (props: object) => unknown; queryMatches?: (props: object) => boolean}}).__sbRuntime;
          if (fiber.memoizedProps && hook?.queryMatches?.(fiber.memoizedProps) === true) queryMatches = true;
          const token = fiber.memoizedProps && hook?.siteOf?.(fiber.memoizedProps);
          if (typeof token === "string" && /^[\w-]{1,8192}$/.test(token)) siteTokens[nodes.length] = token;
        } catch { /* 외부 런타임 충돌 시 호출점만 생략한다. */ }
        nodes.push({ name, queryMatches, parent: parent && indexes.get(parent), controls: owned.get(fiber)!, props });
      }
    } catch {
      // 관찰이 불가능한 React 버전에서는 원본 JSX 근거와 캡처를 유지한다.
      nodes.length = 0;
    }
    return { siteTokens, renderedComponents: nodes.length ? { nodes, truncated } : undefined, sourceTokens: [...tokens],
      simulations: simulations.size ? [...simulations] : undefined };
  }, { selector: elementSelector, mask, attribute: sourceAttribute, credentials }));
}
