import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElementAnalyzer } from "@app-storyboard/core/analyze-elements";
import { encodeSourceId, sourceFingerprint } from "@app-storyboard/core/source-id";

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "component-props-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(([path, source]) => writeFile(join(root, path), source)));
  const token = (path, marker) => {
    const offset = files[path].indexOf(marker);
    assert.notEqual(offset, -1, marker);
    return encodeSourceId(path, offset, sourceFingerprint(files[path]));
  };
  return { token, analyze: createElementAnalyzer(root, () => undefined) };
}

test("follows a child prop by declaration through repeated calls, an alias and a nested callback", async t => {
  const { token, analyze } = await fixture(t, {
    "main.tsx": `import { Row as Item } from "./card";
      function Page({ items, onSelect, active }) {
        return <main>{active ? items.map(item => <Item key={item.id} item={item} select={onSelect} />) :
          <Item item={items[0]} select={onSelect} />}</main>;
      }`,
    "card.tsx": `type Props = { item: {id:string}, select?: (id:string) => void };
      export function Row({ item: value, select: choose = () => {} }: Props) {
        return <Button click={choose} id={value.id}/>;
      }
      function Button(props: {click(id:string):void;id:string}) {
        return <button onClick={() => props.click(props.id)}/>;
      }`,
  });
  const graph = analyze.componentGraph([{ id: "main", pathname: "/", instances: [] }],
    new Map([["main", new Set([token("main.tsx", "<main>"), token("card.tsx", "<button")])]]));
  const component = name => graph.components.find(item => item.name === name);
  const row = component("Row");
  const page = component("Page");
  assert.deepEqual(graph.roots.main, [page.id]);
  assert.deepEqual(page.calls.map(({name, childId, guards}) => [name, childId, guards]),
    [["Item", row.id, ["active"]], ["Item", row.id, ["!(active)"]]]);
  assert.deepEqual(page.calls.map(call => call.props.map(p => p.name)), [["item", "select"], ["item", "select"]]);
  assert.equal(page.calls[0].props[1].fromProp, "onSelect");
  assert.equal(page.calls[1].props[0].expression, "items[0]");
  assert.equal(page.calls[1].source.line, 4);
  const input = row.inputs.find(({name}) => name === "select");
  assert.equal(input.local, "choose");
  assert.equal(input.optional, true);
  assert.match(input.type, /string/);
  assert.match(input.defaultValue, /=>/);
  assert.equal(input.uses[0].kind, "forward");
  assert.equal(row.calls[0].props[0].fromProp, "select");
  assert.equal(row.calls[0].props[1].fromProp, undefined);
  assert.equal(component("Button").inputs.find(i => i.name === "click").uses[0].kind, "call");
});

test("keeps the local type name for an indexed record instead of a truncated object literal", async t => {
  const { token, analyze } = await fixture(t, { "page.tsx": `
    type Query = { items: Array<{ ${Array.from({length: 22}, (_, i) => "field" + i + ": string").join("; ")} }> };
    type ReportItem = Query["items"][number];
    type Props = { item: ReportItem };
    function Panel({item}: Props) { return <div>{item.field1}</div> }` });
  const graph = analyze.componentGraph([{ id: "main", pathname: "/", instances: [] }],
    new Map([["main", new Set([token("page.tsx", "<div>")])]]));
  assert.equal(graph.components[0].inputs[0].type, "ReportItem");
});

test("keeps spread order, distinguishes opaque overrides and gives nested children precedence without recording text", async t => {
  const { token, analyze } = await fixture(t, { "page.tsx": `
    function Entry({primary, title, extra}: {primary: string, title:string, extra: Record<string,string>}) {
      return <section><Box title={primary} warn {...extra} {...{title, msg: "private text"}} password={title} children={primary}>
        <Label/>{"private child"}
      </Box></section>
    }
    function Box({ title = "private default", children }) {
      return <div>{title}{children}</div>
    }` });
  const graph = analyze.componentGraph([{id:"one",instances:[]}], new Map([["one", new Set([token("page.tsx", "<section>")])]]));
  const entry = graph.components.find(c => c.name === "Entry");
  const props = entry.calls.find(c => c.name === "Box").props;
  assert.deepEqual(props.map(p => [p.name, p.status]), [
    ["title","overridden"], ["warn","unknown"], ["...","unknown"], ["title","supplied"], ["msg","supplied"],
    ["password","supplied"], ["children","overridden"], ["children","supplied"]
  ]);
  assert.equal(props[3].fromProp, "title");
  assert.equal(props[5].expression, "…");
  assert.equal(props.at(-1).kind, "children");
  assert.equal(entry.calls.find(c => c.name === "Label").childId, undefined);
  assert.doesNotMatch(JSON.stringify(graph), /private/);
});

test("scopes router JSX to its own screen and refuses stale tokens", async t => {
  const { analyze, token } = await fixture(t, { "app.tsx": `
    import { Route as R } from 'react-router-dom';
    const A = "/a";
    function App() { return <main>
      <R path={A} element={<Card label="one" />} />
      <R path="/b" element={<Card label="two"/>} />
      <R path="/other" element={<Other/>} />
    </main>; }
    function Card({label}) { return <div>{label}</div> }
    function Other() { return <aside/> }
  ` });
  const active = new Set([token("app.tsx", "<main>"), token("app.tsx", "<div>")]);
  const graph = analyze.componentGraph(["a","b","other"].map(id => ({id,pathname:"/"+id,instances:[]})),
    new Map([["a",active],["b",active],["other",new Set([encodeSourceId("app.tsx", 0,"stale")])]]));
  const calls = graph.components.find(c => c.name === "App").calls.filter(c => c.name === "Card");
  assert.deepEqual(calls.map(c => c.screenIds), [["a"],["b"]]);
  assert.deepEqual(graph.roots.a.map(id => graph.components.find(c => c.id === id).name), ["Card", "App"]);
  assert.deepEqual(graph.roots.other, []);
});

test("resolves a local named lazy export, separates a shadowed callback and handles recursion", async t => {
  const { token, analyze } = await fixture(t, { "settings.tsx": `
      export function Settings({ open }) {
        return <><button onClick={open} />{[1].map(open => <button onClick={() => open()} />)}
          {false && <Settings open={open}/>}</>
      }
    `, "app.tsx": `
      import { lazy } from "react";
      const load = () => import("./settings");
      const LazySettings = lazy(() => load().then(mod => ({default: mod.Settings})));
      function Panel({ prefs }) { return <main><LazySettings open={prefs.show}/></main>; }
    ` });
  const graph = analyze.componentGraph([{ id:"settings", instances:[] }], new Map([["settings", new Set([token("app.tsx", "<main>")])]]));
  const source = graph.components.find(c => c.name === "Settings");
  assert.ok(source);
  assert.equal(graph.components.find(c => c.name === "Panel").calls[0].childId, source.id);
  assert.equal(source.calls[0].childId, source.id);
  assert.equal(graph.truncated, false);
  assert.deepEqual(source.inputs[0].uses.map(u => u.kind), ["forward", "forward"]);
});

test("uses an observed wrapper with a direct JSX return and puts the active controls before unrelated chrome", async t => {
  const { analyze, token } = await fixture(t, { "app.tsx": `
    function Toast() { return <aside/> }
    function Other() { return <List mode="other" /> }
    function Saved() { return <List mode="saved" /> }
    function List({mode}) { return <button>{mode}</button> }
  ` });
  const button = token("app.tsx", "<button>");
  const state = {
    renderedComponents: { nodes: [{name:"Saved"}, {name:"List", parent:0}] },
    elements: [{sourceSelector:'[data-app-storyboard-source="' + button + '"]:visible'}],
  };
  const graph = analyze.componentGraph([{id:"saved",instances:[{states:[state]}]}],
    new Map([["saved",new Set([token("app.tsx", "<aside"), button])]]));
  assert.deepEqual(graph.roots.saved.map(id => graph.components.find(c => c.id === id).name), ["Saved", "Toast"]);
  assert.ok(!graph.components.some(c => c.name === "Other"));
});

test("resolves a conditional fragment wrapper only for a matching observed child", async t => {
  const {analyze, token} = await fixture(t, {"page.tsx": `
    const Calendar = ({ready, select}) => ready && <><List onPick={select} />{ready && <Note/>}</>;
    function Copy() { return <List onPick={() => {}}/> }
    function List({onPick}) { return <button onClick={onPick}>Choose</button> }
    function Note() { return <aside/> }`});
  const state = {renderedComponents:{nodes:[{name:"Calendar"}, {name:"List", parent:0}]}};
  const graph = analyze.componentGraph([{id:"calendar", instances:[{states:[state]}]}],
    new Map([["calendar",new Set([token("page.tsx", "<button")])]]));
  const root = graph.components.find(c => c.id === graph.roots.calendar[0]);
  assert.equal(root.name, "Calendar");
  assert.equal(root.calls[0].props[0].fromProp, "select");
  assert.ok(!graph.components.some(c => c.name === "Copy"));
});

test("an index child never leaks to nested routes and an overwritten prop is only read", async t => {
  const { token, analyze } = await fixture(t, { "app.tsx": `
    import { Route } from "react-router";
    function App({choose, override, extra}) { return <main>
      <Route path="/settings">
        <Route index element={<Preferences onClick={choose} {...{onClick:override}}/>}/>
        <Route path="privacy" element={<Privacy onClick={choose} {...extra}/>}/>
      </Route>
      <button onClick={choose} {...extra}/>
    </main> }
  ` });
  const active = new Set([token("app.tsx", "<main>")]);
  const graph = analyze.componentGraph(["settings","settings/privacy"].map(id => ({id,pathname:"/"+id,instances:[]})),
    new Map([["settings",active],["settings/privacy",active]]));
  const app = graph.components.find(c => c.name === "App");
  assert.deepEqual(app.calls.find(c => c.name === "Preferences").screenIds, ["settings"]);
  assert.deepEqual(app.calls.find(c => c.name === "Privacy").screenIds, ["settings/privacy"]);
  assert.deepEqual(app.inputs.find(i => i.name === "choose").uses.map(u => u.kind), ["read","read","read"]);
});

test("keeps only canonical, verified source ids to restore noninteractive roots", async t => {
  const { token, analyze } = await fixture(t, {"page.tsx": "function Page(){return <main/>}"});
  const screens = [{id:"one", instances:[]}];
  const valid = token("page.tsx", "<main");
  const alias = Buffer.from(JSON.stringify(["./page.tsx", ...JSON.parse(Buffer.from(valid, "base64url")).slice(1)])).toString("base64url");
  const graph = analyze.componentGraph(screens, new Map([["one",new Set([alias,"invalid"])]]));
  assert.deepEqual(graph.sourceTokens.one, [valid]);
  const restored = analyze.componentGraph(screens, new Map([["one", new Set(graph.sourceTokens.one)]]));
  assert.deepEqual(restored, graph);
});
