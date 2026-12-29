// 서로 다른 앱의 원본과 정답을 별도로 정의한다. 사용자 동작 순서와 JSX 위치는 채점·독립 검증에만 쓴다.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const html = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/main.jsx"></script>';
const dependencies = Object.fromEntries(["react", "react-dom", "react-router"].map(name => [name, require(name + "/package.json").version]));
const base = { "index.html": html, "package.json": JSON.stringify({ private: true, type: "module", dependencies }) };

const workshop = {
  ...base,
  "useDrawer.js": `import { useCallback, useState } from "react";
export function useDrawer() {
  const [panel, setPanel] = useState("Tools");
  const show = useCallback(() => setPanel("Options"), []);
  const hide = useCallback(() => setPanel("Tools"), []);
  return { panel, show, hide };
}`,
  "Tools.jsx": `import React, { useState } from "react";
import { Link } from "react-router";
import { useDrawer } from "./useDrawer";
function Trigger({ onReveal }) {
  return <button onClick={onReveal}>Adjust</button>;
}
function Toolbar({ reveal }) {
  return <aside><Trigger onReveal={reveal} /></aside>;
}
export default function Tools() {
  const { panel, show, hide } = useDrawer();
  const [open, setOpen] = useState(false);
  if (open) return <section role="dialog" aria-modal="true"><h1>Shortcuts</h1>
    <button onClick={() => setOpen(false)}>Dismiss</button></section>;
  return <main><h1>{panel}</h1>
    {panel === "Tools" ? <>
      <Toolbar reveal={show}/>
      <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Keyboard</button>
      <Link to="/shelf">Browse</Link>
      <button disabled>Sync</button>
    </> : <>
      <button onClick={hide}>Cancel</button>
      <Link to="/guide?topic=tools">Guide</Link>
    </>}
  </main>;
}`,
  "main.jsx": `import React, {useState, useEffect} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Routes,Route,useNavigate,useParams,Link} from "react-router";
import Tools from "./Tools";
function Book({book, select}) {
  return <button onClick={() => select(book.id)}>{book.title}</button>
}
function Shelf() {
  const [books, setBooks] = useState(null);
  const go = useNavigate();
  useEffect(() => { fetch("/api/books").then(res => res.json()).then(setBooks); }, []);
  const select = id => go("/book/" + id);
  if (!books) return <main aria-busy="true">Preparing</main>;
  return <main><h1>Shelf</h1>
    {books.map(b => <Book key={b.id} book={b} select={select}/>)}
    <button onClick={() => go("/")}>Exit</button>
  </main>;
}
function Reader() {
  const {id} = useParams();
  const [notes,setNotes] = useState(false);
  return <main><h1>{notes ? "Notes " : "Reading "}{id}</h1>
    {notes ? <button onClick={() => setNotes(false)}>Collapse</button>
      : <button onClick={() => setNotes(true)}>Annotate</button>}
    <Link to="/shelf">Return</Link>
  </main>;
}
function Guide() {
  return <main><h1>Guide</h1><Link to="/">Finish</Link></main>;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
  <Route path="/" element={<Tools/>}/>
  <Route path="/shelf" element={<Shelf/>}/>
  <Route path="/book/:id" element={<Reader/>}/>
  <Route path="/guide" element={<Guide/>}/>
</Routes></BrowserRouter>);`,
};

const itinerary = {
  ...base,
  "Calendar.jsx": `import React, {useReducer, useState} from "react";
import {useNavigate} from "react-router";
function useSelection() {
  const [slot, dispatch] = useReducer((current, next) => next, null);
  const choose = slot => dispatch(slot);
  return {slot, choose};
}
function Slot({time, pick}) {
  return <button onClick={() => pick(time)}>{time}</button>;
}
function Schedule({choose}) {
  return <article>{["Morning","Evening"].map(time => <Slot key={time} time={time} pick={choose}/>)}</article>;
}
export default function Calendar() {
  const {slot,choose} = useSelection();
  const [step, setStep] = useState(0);
  const navigate = useNavigate();
  if (!slot) return <main><h1>Calendar</h1>
    <Schedule choose={choose} />
    <button onClick={() => navigate("/archive")}>Past trips</button>
    <button onClick={() => {}}>Refresh</button>
  </main>;
  if (step) return <main><h1>Review {slot}</h1>
    <button onClick={() => setStep(0)}>Edit</button>
    <button onClick={() => navigate("/map?time=" + slot)}>Preview map</button>
  </main>;
  return <main><h1>Selected {slot}</h1>
    <button onClick={() => choose(null)}>Clear</button>
    <button onClick={() => setStep(1)}>Review</button>
  </main>;
}`,
  "main.jsx": `import React, {useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {HashRouter,Routes,Route,useSearchParams,Link} from "react-router";
import Calendar from "./Calendar";
function Archive() {
  const [recent,setRecent] = useState(null);
  const [details,setDetails] = useState(false);
  useEffect(() => { fetch("/api/recent").then(res => res.json()).then(setRecent); }, []);
  if (!recent) return <main aria-busy="true">Loading</main>;
  if (details) return <dialog open><h1>{recent.destination}</h1>
    <button onClick={() => setDetails(false)}>Done</button></dialog>;
  return <main><h1>History</h1>
    <button aria-haspopup="dialog" onClick={() => setDetails(true)}>Last trip</button>
    <Link to="/">Schedule</Link>
  </main>;
}
function MapPage() {
  const [params] = useSearchParams();
  return <main><h1>Map {params.get("time")}</h1><Link to="/">Reset</Link></main>;
}
createRoot(document.getElementById("root")).render(<HashRouter><Routes>
  <Route path="/" element={<Calendar/>}/>
  <Route path="/archive" element={<Archive/>}/>
  <Route path="/map" element={<MapPage/>}/>
</Routes></HashRouter>);`,
};

// [출발 제목, 사용자에게 보이는 조작, 도착 제목, 원본 컴포넌트, 예상 효과, 선언을 구별할 텍스트]
const dev = {
  files: workshop, group: "dev",
  mocks: [{url:"/api/books", json:[{id:"a",title:"Atlas"},{id:"b",title:"Birds"}]}],
  states: { Tools:"/", Options:"/", Shortcuts:"/", Shelf:"/shelf", Guide:"/guide?topic=tools",
    "Reading a":"/book/a", "Notes a":"/book/a", "Reading b":"/book/b", "Notes b":"/book/b" },
  reads: {Shelf:"/api/books"},
  props: {Adjust:["Trigger","onReveal","Toolbar","reveal"]},
  actions: [
    ["Tools","Adjust","Options","Tools","state-update"],
    ["Tools","Keyboard","Shortcuts","Tools","state-update"],
    ["Tools","Browse","Shelf","Tools","link"],
    ["Tools","Sync",null,"Tools","disabled"],
    ["Shortcuts","Dismiss","Tools","Tools","state-update"],
    ["Options","Cancel","Tools","Tools","state-update"],
    ["Options","Guide","Guide","Tools","link"],
    ["Guide","Finish","Tools","main","link"],
    ["Shelf","Exit","Tools","main","router"],
    ...[["a","Atlas"],["b","Birds"]].flatMap(([id,title])=>[
      ["Shelf",title,"Reading "+id,"main","router","{book.title}"],
      ["Reading "+id,"Annotate","Notes "+id,"main","state-update"],
      ["Notes "+id,"Collapse","Reading "+id,"main","state-update"],
      ["Reading "+id,"Return","Shelf","main","link"],
      ["Notes "+id,"Return","Shelf","main","link"],
    ]),
  ],
};
const held = {
  files: itinerary, group: "holdout",
  mocks:[{url:"/api/recent",json:{destination:"Coast"}}],
  states: {Calendar:"/", History:"/archive", Coast:"/archive",
    "Selected Morning":"/", "Selected Evening":"/", "Review Morning":"/", "Review Evening":"/",
    "Map Morning":"/map?time=Morning", "Map Evening":"/map?time=Evening"},
  reads:{History:"/api/recent"},
  props:{Morning:["Slot","pick","Schedule","choose"], Evening:["Slot","pick","Schedule","choose"]},
  actions:[
    ["Calendar","Past trips","History","Calendar","router"],
    ["Calendar","Refresh",null,"Calendar","noop"],
    ["History","Schedule","Calendar","main","link"],
    ["History","Last trip","Coast","main","state-update"],
    ["Coast","Done","History","main","state-update"],
    ...["Morning","Evening"].flatMap(time=>[
      ["Calendar",time,"Selected "+time,"Calendar","state-update","{time}"],
      ["Selected "+time,"Clear","Calendar","Calendar","state-update"],
      ["Selected "+time,"Review","Review "+time,"Calendar","state-update"],
      ["Review "+time,"Edit","Selected "+time,"Calendar","state-update"],
      ["Review "+time,"Preview map","Map "+time,"Calendar","router"],
      ["Map "+time,"Reset","Calendar","main","link"],
    ]),
  ],
};

// 저장된 소스 토큰이나 엔진의 소스 매핑을 읽지 않고 원문에서 줄과 열을 계산한다.
export function fixtures() {
  return [dev,held].map(({actions,...app}) => {
    const edges = actions.map(([from,label,to,component,effect,marker=label], index) => {
      const file = component + ".jsx", code = app.files[file];
      const needle = ">" + marker + "<";
      const point = code.indexOf(needle);
      assert(point > 0 && point === code.lastIndexOf(needle), label);
      const start = code.lastIndexOf("<",point);
      const lines = code.slice(0,start).split("\n");
      assert(/^<(Link|button)\b/.test(code.slice(start)));
      return {id:app.group+"-"+(index+1),from,label,to,effect,file,line:lines.length,column:lines.at(-1).length+1};
    });
    return {...app,edges};
  });
}
