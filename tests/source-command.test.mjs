import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sourceCommand } from "../packages/cli/dist/source-command.js";

test("source command saves registered JSX without a browser and excludes private imports from evidence", async t => {
  const work = await mkdtemp(join(tmpdir(), "source-command-"));
  t.after(() => rm(work, { recursive:true, force:true }));
  const root = join(work, "web"), out = join(work, "out");
  await mkdir(root);
  await writeFile(join(root,"package.json"), '{"name":"react-test"}');
  await writeFile(join(work,"outside.tsx"), 'export function External(){return <button onClick={()=>alert()}>hiddenLabel</button>}');
  await symlink(join(work,"outside.tsx"),join(root,"External.tsx"));
  await writeFile(join(root,"main.tsx"), `import {External} from "./External"
import {Route, Routes} from "react-router-dom"
function Home(){return <section><External/></section>}
export default function App(){return <Routes><Route path="/home" element={<Home/>}/></Routes>}`);
  await sourceCommand(["--project",root,"--output",out,"--no-ai","--no-view"],work);
  const data=await readFile(join(out,(await readdir(out))[0],"result.json"),"utf8");
  assert.equal(JSON.parse(data).pages.find(p=>p.path==="/home").name,"Home");
  assert.doesNotMatch(data,/hiddenLabel|outside\.tsx|External\.tsx/);
});

import {buildSourceBoard} from "@app-storyboard/core/source-board";

async function fixture(t, code) {
  const dir=await mkdtemp(join(tmpdir(),"board-root-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,"main.tsx"), code);
  return buildSourceBoard(dir,dir);
}

test("an index redirect and the children inside a local guard survive a parent path",async t=>{
  const b=await fixture(t,`import {createBrowserRouter, Navigate, Outlet} from "react-router-dom"
function Frame(){return <Outlet/>}
function Guard({children}){return <div>{children}</div>}
function Home(){return <h1>Home</h1>}
const router=createBrowserRouter([{path:"/",element:<Frame/>,children:[
 {index:true,element:<Navigate to="/home"/>},
 {path:"home",element:<Guard><Home/></Guard>},
]}])`);
  assert.equal(b.pages.find(p=>p.path==="/").redirect,"/home");
  const home=b.pages.find(p=>p.path==="/home");
  const names=ids=>ids.map(id=>b.graph.components.find(c=>c.id===id).name);
  assert.deepEqual(names(home.roots),["Home"]);
  assert.deepEqual(names(home.layouts),["Frame","Guard"]);
});

test("a named render tree preserves the root and matches only JSX branches to a route dictionary",async t=>{
  const b=await fixture(t,`import { createRoot } from "react-dom/client"
const routePaths={prefs:"/settings",empty:"/empty"}
function Settings(){return <h1>Settings</h1>}
function App({route}){switch(route){case "prefs":return <Settings/>;case "empty":return null}return <main/>}
const tree=(<App/>)
createRoot(document.body).render(tree)`);
  assert.equal(b.pages.find(p=>p.path==="/settings")?.name,"Settings");
  assert.ok(b.pages.some(p=>p.name==="App"));
  assert.ok(!b.pages.some(p=>p.path==="/empty"));
});

test("a custom query hook retains operation names and never includes runtime values",async t=>{
  const board=await fixture(t, `function useBooks(){
    return useQuery({queryFn:()=>graphqlRequest("query Books { books { id } }",{token:"private-value"})})
  }
  function Shelf(){const books=useBooks();return <p>{books.length}</p>}
  createRoot(document.body).render(<Shelf/>)`);
  assert.ok(board.facts.some(f=>f.kind==="api" && f.name.includes("Books")));
  assert.ok(!JSON.stringify(board).includes("private-value"));
});
