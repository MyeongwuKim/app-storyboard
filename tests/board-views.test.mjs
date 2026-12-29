import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({ stdin: {
  contents: 'export * from "./flow-graph.ts"; export * from "./flow-pages.ts";',
  resolveDir: fileURLToPath(new URL("../packages/viewer/src/", import.meta.url)),
}, bundle: true, format: "esm", platform: "node", write: false });
const { buildBoard, layoutBoard, pageGroups, layoutPages, frameId, routeCanvasEdges } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

const endpoint = (screenId, stateId = "root", instanceId = "a") => ({screenId, stateId, instanceId});
function fixture() {
  const origin = "http://localhost:5173/";
  const instance = (path, id = "a") => ({id, url:origin + path, initialStateId:"root", states:[
    {id:"root", url:origin + path, capture:{width:390,height:844}},
  ]});
  const screens = ["home", "detail", "account"].map(id => ({id, pathname:"/"+id, title:id, instances:[instance(id)]}));
  const first = screens[0].instances[0].states[0];
  screens[0].instances[0].states.push({...first,id:"sheet",overlay:"sheet",heading:"Choose"});
  screens[0].instances.push(instance("home?mode=alt", "b"));
  const home = endpoint("home"), sheet = endpoint("home","sheet"), other = endpoint("home","root","b");
  const detail = endpoint("detail"), account = endpoint("account");
  const click = (from, to, label) => ({from,to,label,trigger:"element-click"});
  const run = {startUrl:origin+"home",screens,transitions:[
    click(home,sheet,"Options"),click(sheet,detail,"Open"),click(other,detail,"Open"),
    click(detail,sheet,"Back"),click(detail,account,"Profile")
  ]};
  return {run,home,sheet,other,detail,account};
}

test("page groups preserve the actual origins of identical actions, including alternate queries", () => {
  const {run,home,sheet,other,detail} = fixture();
  const input = structuredClone(run);
  const board = buildBoard(run), pages = pageGroups(board);
  const main = layoutPages(board, pages, "flow", new Set(), false, false, "");
  assert.equal(main.sections[0].root, frameId(home));
  assert.equal(main.frames.length, 3);
  assert.equal(main.connections.length, 2);
  const group = main.connections.find(edge => edge.from === frameId(home) && edge.to === frameId(detail));
  assert.deepEqual(group.actions.map(action => action.from), [frameId(sheet),frameId(other)]);
  assert.equal(group.actualFrom,frameId(sheet));
  assert.deepEqual(input,run);
});

test("expanded pages keep sheet hierarchy, return direction and query variants separate", () => {
  const {run,home,sheet,other,detail,account} = fixture();
  const board = buildBoard(run), pages = pageGroups(board);
  const open = new Set([frameId(home)]);
  const structure = layoutPages(board,pages,"structure",open,false,false);
  assert.equal(structure.frames.length, 5);
  assert.deepEqual(structure.connections.map(e=>[e.from,e.to]), [[frameId(home),frameId(sheet)]]);
  assert.deepEqual(pages.children.get(frameId(home)).map(c=>c.kind), ["overlay","instance"]);
  const focus = layoutPages(board,pages,"flow",open,false,false,frameId(sheet));
  assert.equal(focus.positions.has(frameId(other)),false);
  assert.equal(focus.positions.has(frameId(account)),false);
  assert.ok(focus.connections.some(e=>e.from===frameId(detail)&&e.to===frameId(sheet)&&e.label==="Back"));
  const all = layoutPages(board,pages,"flow",open,true,true);
  assert.deepEqual(all.connections.flatMap(e=>e.actions).map(e=>e.id).sort(),board.transitions.map(e=>e.id).sort());
  assert.equal(routeCanvasEdges(all, true).length, all.connections.length);
});

test("the collapsed detail layout keeps the real origin and destination of a child action", () => {
  const {run,home,sheet,detail} = fixture();
  const board = buildBoard(run);
  const collapsed = layoutBoard(board, new Set([frameId(home)]), true, true, true);
  const link = collapsed.connections.find(e=>e.from===frameId(home)&&e.to===frameId(detail));
  assert.equal(link.actualFrom,frameId(sheet));
  assert.equal(link.actualTo,frameId(detail));
  const reverse = collapsed.connections.find(e=>e.from===frameId(detail)&&e.to===frameId(home));
  assert.equal(reverse.actualTo,frameId(sheet));
});
