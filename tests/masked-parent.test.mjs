import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("a masked child permits only the public control's JSX location, never its content or automation", async t => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({privacy:{mask:[".private"]},
      scenarios:[{name:"Local",startUrl:"/",steps:[{label:"Open",selector:"#public",expect:{visible:["#details"]}}]}]}),
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
function Panel() {
  const [open,setOpen] = React.useState(false);
  return <main><h1>Example</h1>
    <button id="public" onClick={() => setOpen(true)}><span className="private">fixture-identifier</span></button>
    <button className="private">private-control</button>
    <section className="private"><button>masked-ancestor</button></section>
    {open && <h2 id="details">Details</h2>}
  </main>;
}
createRoot(document.getElementById("root")).render(<Panel/>);`,
  },{plugins:[storyboard()]});
  const {manifest} = await analyzeProject(app);
  assert.doesNotMatch(JSON.stringify(manifest), /maskedParentToken|fixture-identifier|private-control|masked-ancestor/);
  const [parent, self, child] = manifest.screens[0].instances[0].states[0].elements;
  for (const el of [parent,self,child]) {
    assert.equal(el.name,"Redacted element");
    for (const field of ["handler","callGraph","sourceSelector","href","action","maskedParentToken"]) assert.equal(el[field],undefined,field);
    assert.doesNotMatch(JSON.stringify(el),/fixture-identifier|private-control|masked-ancestor/);
  }
  assert.equal(self.source,undefined);
  assert.equal(child.source,undefined);
  assert.deepEqual(parent.source,{file:"main.tsx",line:6,column:5,snippet:""});
  assert.deepEqual(manifest.transitions.map(t=>[t.trigger,t.elementId]),[["scenario-click",parent.id]]);
});

test("repeated buttons with the same masked content cannot prove which row was replayed", async t => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({privacy:{mask:[".private"]},
      scenarios:[{name:"Choose", startUrl:"/", steps:[{label:"Pick",selector:"#choice-2",expect:{visible:["#selected"]}}]}]}),
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
function List() {
  const [selected,setSelected] = React.useState(false);
  return <main><h1>Choices</h1>
    {[1,2].map(i => <button id={"choice-"+i} key={i} onClick={() => setSelected(true)}><span className="private">{i}</span></button>)}
    {selected && <h2 id="selected">Selected</h2>}
  </main>;
}
createRoot(document.getElementById("root")).render(<List/>);`,
  },{plugins:[storyboard()]});
  const {manifest} = await analyzeProject(app);
  assert.equal(manifest.screens[0].instances[0].states[0].elements.length,2);
  assert.equal(manifest.transitions.length,0);
  assert.ok(manifest.diagnostics.some(d=>d.code==="scenario-step"));
});
