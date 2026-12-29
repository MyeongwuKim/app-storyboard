import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { buildSourceBoard } from "../packages/core/dist/source-board.js";

test("source board resolves nested layouts, lazy list props and modal callbacks without a browser", async t => {
  const root = await mkdtemp(resolve("test-board-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "App.tsx"), `
import { lazy } from "react"
import { createBrowserRouter, Link, Navigate, Outlet } from "react-router-dom"
function defer(load) { return Promise.resolve().then(load) }
const Landing = lazy(() => defer(() => import("./Home").then(({Home}) => ({default: Home}))))
function Shell(){return <><nav><Link to="/home">Start</Link><Link to="/other">Other</Link></nav><Outlet/></>}
function Other(){return <p>Other</p>}
export const router=createBrowserRouter([{element:<Shell/>,children:[
 {index:true,element:<Navigate to="/home"/>},{path:"home",element:<Landing/>},{path:"other",Component:Other}
]}])`);
  await writeFile(join(root, "Home.tsx"), `
import { useState } from "react"
function Product({item}) { return <span>{item.title}</span> }
function FullPopup({onClose}) { return <button onClick={onClose}>Close me</button> }
function useProducts(){return useQuery({queryKey:["items"],queryFn:()=>fetch("/items")})}
export function Home(){
 const [open,setOpen]=useState(false)
 const items=useProducts().data
 return <><button onClick={()=>setOpen(true)}>Open me</button>
 {open && <FullPopup onClose={()=>setOpen(false)}/>}
 {items.length ? items.map(item=><Product key={item.id} item={item}/>): <p>Empty</p>}</>
}`);
  const board = buildSourceBoard(root, root);
  const page = board.pages.find(p => p.path === "/home");
  const component = name => board.graph.components.find(c => c.name === name);
  assert.equal(board.pages.find(p => p.path === "/").redirect, "/home");
  assert.deepEqual(page.roots, [component("Home").id]);
  assert.deepEqual(page.layouts, [component("Shell").id]);
  assert.ok(component("Home").calls.some(c => c.childId === component("Product").id && c.props.some(p => p.name === "item")));
  assert.ok(board.facts.some(f => f.kind === "repeat" && f.name.includes("items")));
  assert.ok(board.facts.some(f => f.kind === "query" && f.component === component("Home").id));
  assert.ok(board.actions.some(a => a.kind === "navigate" && a.shared && a.target === "/other"));
  for (const kind of ["open", "close"]) {
    const a = board.actions.find(a => a.kind === kind && a.target === "FullPopup");
    assert.deepEqual(a?.pages, [page.id]);
    assert.equal(a.source.file, "Home.tsx");
    assert.ok(a.handler);
  }
  assert.deepEqual(board.images, []);
});

test("navigation visibility and nested map destinations respect layout guards in JavaScript", async t => {
  const root = await mkdtemp(resolve("test-board-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "app.jsx"), `
import { Link, Outlet, useLocation, useNavigate, createBrowserRouter, matchPath } from "react-router-dom"
const sections=[{links:[{path:"/catalog",title:"Catalog"},{path:"/about",title:"About"}]}]
function Navigation(){return <nav>{sections.map(s=><div>{s.links.map(({path,title})=><Link to={path}>{title}</Link>)}</div>)}</nav>}
function Layout(){
 const current=useLocation()
 const hidden=["/detail/:id"].some(path=>matchPath(path,current.pathname))
 return <>{!hidden&&<Navigation/>}<Outlet/></>
}
function Catalog(){
 const nav=useNavigate()
 return <button onClick={()=>nav(\`/detail/\${row.id}\`)}>Details</button>
}
function Info(){ const go=useNavigate(); return <button onClick={()=>go(-1)}>Back</button> }
createBrowserRouter([{element:<Layout/>,children:[
 {path:'catalog',element:<Catalog/>},{path:'about',element:<Info/>},{path:'detail/:id',element:<Info/>}
]}])`);
  const board = buildSourceBoard(root, root);
  const nav = board.actions.filter(a => a.kind === "navigate" && a.shared);
  assert.deepEqual(nav.map(a => a.target), ["/catalog", "/about"]);
  for (const a of nav) assert.deepEqual(a.pages, ["/catalog", "/about"]);
  assert.ok(board.actions.some(a => a.kind === "back" && a.pages.includes("/detail/:id")));
  assert.ok(board.actions.some(a => a.kind === "navigate" && a.target === "/detail/:id" && a.pages.includes("/catalog")));
});
