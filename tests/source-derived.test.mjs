import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { buildSourceBoard } from "../packages/core/dist/source-board.js";

async function actions(t, source) {
  const root = await mkdtemp(resolve("test-derived-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "app.jsx"), `
import { useState, useMemo, useReducer } from "react"
import { createPortal } from "react-dom"
import { createBrowserRouter, useSearchParams } from "react-router-dom"
function Viewer({onClose}) { return <button onClick={onClose}>Dismiss</button> }
${source}
createBrowserRouter([{path:'/items',Component:Items}])
`);
  return buildSourceBoard(root, root).actions;
}

test("a conditional viewer uses its own setter, including inside a portal and memoized lookup", async t => {
  const rows = await actions(t, `
function Items({items}) {
 const [enabled, setEnabled] = useState(false)
 const [picked, setPicked] = useState(null)
 const [focus, setFocus] = useState(null)
 const [params, setParams] = useSearchParams()
 const linked = params.get("active") || picked
 const active = useMemo(() => items.find(row => row.id === linked), [items, linked])
 const record = active ?? remote.data
 function close() { setPicked(null); setParams({}) }
 return <>
  <button onClick={() => setEnabled(true)}>Enable</button>
  <button onClick={() => setPicked(items[0].id)}>Select</button>
  <button onClick={() => setFocus({id:5})}>Focus</button>
  {enabled && focus && items.some(row => row.id === focus.id) && <Viewer onClose={() => setFocus(null)}/>}
  {enabled && record && createPortal(<Viewer onClose={close}/>, document.body)}
 </>
}`);
  assert.deepEqual(rows.filter(r => r.kind === "open" && r.target === "Viewer").map(r => r.label).sort(), ["Focus", "Select"]);
  const closed = rows.filter(r => r.kind === "close" && r.label === "Dismiss");
  assert.equal(closed.length, 2);
  assert.equal(new Set(closed.map(r => r.handler.line)).size, 2);
  assert.equal(rows.find(r => r.label === "Enable").kind, "state");
});

test("names and unrelated predicates cannot prove a disclosure", async t => {
  const rows = await actions(t, `
function MenuPanel(){return <aside>Static</aside>}
function Items(){
 const [show,setShow]=useState(false)
 const [other,setOther]=useState(false)
 return <><button onClick={()=>setShow(true)}>Enable</button>
 {show && <MenuPanel/>}
 {show && <Viewer onClose={()=>setOther(false)}/>}
 </>
}`);
  assert.equal(rows.find(r => r.label === "Enable").kind, "state");
  assert.equal(rows.some(r => r.kind === "close"), false);
});

test("reducer actions use their return field and shared callbacks require the mounting site", async t => {
  const rows = await actions(t, `
function reduce(state, action) {
 switch (action.type) {
   case 'present': return {expanded:true}
   case 'dismiss': return {expanded:false}
   default: return state
 }
}
function Items() {
 const [state, dispatch] = useReducer(reduce, {expanded:false})
 const reset = () => dispatch({type:'dismiss'})
 return <><button onClick={()=>dispatch({type:'present'})}>Present</button>
   <button onClick={()=>dispatch({type:'ignored'})}>Ignored</button>
   <button onClick={reset}>Reset</button>
   {state.expanded && <Viewer onClose={reset}/>}</>
}`);
  assert.equal(rows.find(r => r.label === "Present").kind, "open");
  assert.equal(rows.find(r => r.label === "Dismiss").kind, "close");
  for (const label of ["Reset", "Ignored"]) assert.equal(rows.find(r => r.label === label).kind, "state");
});

test("custom hook and store selectors refer to the same state as their disclosure controls", async t => {
  const rows = await actions(t, `
import { create } from 'zustand'
const usePanel = create(set=>({
 visible:false, launch:()=>set({visible:true}), hide:()=>set({visible:false})
}))
function useSelection(){
 const [shown,setShown]=useState(false)
 return {shown, choose:()=>setShown(true), clear:()=>setShown(false)}
}
function Items() {
 const {shown, choose, clear}=useSelection()
 const visible=usePanel(s=>s.visible)
 const launch=usePanel(s=>s.launch)
 const hide=usePanel(s=>s.hide)
 return <><button onClick={choose}>Choose</button>
 <button onClick={()=>launch()}>Launch</button>
 {shown && <Viewer onClose={clear}/>}
 <Viewer opened={visible} onClose={hide}/></>
}`);
  for (const label of ["Choose", "Launch"]) assert.equal(rows.find(r => r.label === label).kind, "open");
  assert.equal(rows.filter(r => r.kind === "close" && r.target === "Viewer").length, 2);
});

test("two instances of one viewer preserve distinct opening and closing sites", async t => {
  const rows = await actions(t, `
function Items(){
 const [panel,setPanel]=useState(null)
 const close=()=>setPanel(null)
 return <><button onClick={()=>setPanel('a')}>A</button>
   <button onClick={()=>setPanel('b')}>B</button>
   {panel==='a' && <Viewer onClose={close}/>}
   {panel==='b' && <Viewer onClose={close}/>}</>
}`);
  const opened = rows.filter(r => r.kind === "open").map(r => r.via.at(-1).line);
  const closed = rows.filter(r => r.kind === "close" && r.label === "Dismiss").map(r => r.via.at(-1).line);
  assert.equal(new Set(opened).size, 2);
  assert.deepEqual(closed.sort(), opened.sort());
});

test("the selection from a mapped entry opens a non-null guard and a functional edit stays in place", async t => {
  const rows = await actions(t, `
function Items({entries}) {
 const [choice,setChoice]=useState(null)
 return <>{entries.map(entry => <button onClick={()=>setChoice(entry)}>Select</button>)}
   <button onClick={()=>setChoice(item=>({...item,edited:true}))}>Edit</button>
   {choice !== null && <Viewer onClose={()=>setChoice(null)}/>}</>
}`);
  assert.equal(rows.find(r => r.label === "Select").kind, "open");
  assert.equal(rows.find(r => r.label === "Edit").kind, "state");
});

test("a false, null or numeric equality cannot use the direction of a truthy property", async t => {
  for (const literal of ["false", "null", "0", "-1", "undefined"]) {
    const rows = await actions(t, `
function Items(){
 const [stage,setStage]=useState({visible:false})
 return <><button onClick={()=>setStage({visible:true})}>Change</button>
  <Viewer open={stage.visible === ${literal}} onClose={()=>setStage({visible:false})}/></>
}`);
    assert.equal(rows.find(r => r.label === "Change").kind, "state", literal);
    assert.equal(rows.some(r => r.kind === "close"), false, literal);
  }
});

test("mapped link preserves the common pathname when only the query branch changes", async t => {
  const rows = await actions(t, `
import {Link} from "react-router-dom"
const options=[{url:"/items",name:"Shelf"}]
function Items({search}) {
  return options.map(o => <Link to={search ? {pathname:o.url,search} : o.url}>{o.name}</Link>)
}`);
  assert.ok(rows.some(r=>r.kind==="navigate" && r.target==="/items"));
});
