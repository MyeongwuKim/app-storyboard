import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { buildSourceBoard } from "../packages/core/dist/source-board.js";

test("a reused close callback retains its actual sheet site and an ambiguous reset stays unassigned", async t => {
  const root = await mkdtemp(resolve("test-board-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "app.jsx"), `
import { useState } from 'react'
import { createBrowserRouter, Link, useNavigate } from 'react-router-dom'
function Shell({onClose}) {return <button onClick={onClose}>Close</button>}
function SizeSheet({onClose}) {return <Shell onClose={onClose}/>}
function ColorSheet({onClose}) {return <Shell onClose={onClose}/>}
function Items(){
 const [panel,setPanel]=useState(null)
 const close=()=>setPanel(null)
 const go=useNavigate()
 return <><button onClick={close}>Reset</button>
 {panel==='size' && <SizeSheet onClose={close}/>}
 {(panel==='color' || panel==='shade') && <ColorSheet onClose={close}/>}
 <Link to="/items/42">Fixed</Link>
 <button onClick={()=>go('/items/12')}>Go</button>
 <Link to={\`/items/\${id}?tab=info\`}>Dynamic</Link></>
}
function Detail(){return <p>Details</p>}
createBrowserRouter([{path:'/items',Component:Items},{path:'/items/:id',Component:Detail}])`);
  const { actions } = buildSourceBoard(root, root);
  const close = actions.filter(a => a.kind === "close" && a.label === "Close");
  assert.deepEqual(close.map(a => a.target).sort(), ["ColorSheet", "SizeSheet"]);
  assert.equal(actions.find(a => a.label === "Reset")?.kind, "state");
  assert.deepEqual(actions.filter(a => a.target === "/items/:id").map(a => a.label).sort(), ["Dynamic", "Fixed", "Go"]);
});
