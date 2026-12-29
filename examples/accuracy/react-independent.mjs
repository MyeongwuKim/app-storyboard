// 별도 검증 표본. 정답에는 사용자에게 보이는 제목·조작 이름과 원본 JSX 선언의 시작 위치만 사용한다.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const dependencies = Object.fromEntries(["react", "react-dom", "react-router"].map(name => [name, require(name + "/package.json").version]));
const files = {
  "package.json": JSON.stringify({private:true,type:"module",dependencies}),
  "index.html": '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Field notes</title><div id="app"></div><script type="module" src="/main.jsx"></script>',
  "main.jsx": `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Route,Routes,Link} from "react-router";
import Library from "./Library";
import Drill from "./Drill";

function Desk() {
  const [instructions, show] = useState(false);
  if (instructions) return <section role="dialog" aria-modal="true">
    <h1>Instructions</h1>
    <button onClick={() => show(false)}>Understood</button>
  </section>;
  return <main><h1>Study desk</h1>
    <Link to="/library">Study cards</Link>
    <button aria-haspopup="dialog" onClick={() => show(true)}>How it works</button>
    <button disabled>Export scores</button>
  </main>;
}

createRoot(document.getElementById("app")).render(<BrowserRouter>
  <Routes>
    <Route index element={<Desk/>}/>
    <Route path="/library" element={<Library/>}/>
    <Route path="/practice/:topic" element={<Drill/>}/>
  </Routes>
</BrowserRouter>);`,
  "Library.jsx": `import React, {memo,useEffect,useState} from "react";
import {useNavigate,useSearchParams,Link} from "react-router";

const Topic = memo(function Topic({title,code,onChoose}) {
  return <button onClick={() => onChoose(code)}>{title}</button>;
});
function Shelves({cards, choose}) {
  return <section>{cards.map(c =>
    <Topic key={c.code} title={c.title} code={c.code} onChoose={choose}/>
  )}</section>;
}
export default function Library() {
  const [cards, update] = useState();
  const go = useNavigate();
  const [params] = useSearchParams();
  useEffect(() => { fetch("/api/topics").then(r => r.json()).then(update); }, []);
  const choose = code => go("/practice/" + code);
  if (!cards) return <main aria-busy="true">Loading topics</main>;
  if (params.get("view")==="about") return <main><h1>Library guide</h1>
    <button onClick={() => go("/library")}>Close guide</button>
    <Link to="/">Exit guide</Link>
  </main>;
  return <main><h1>Library</h1>
    <Shelves cards={cards} choose={choose}/>
    <Link to="/library?view=about">About this library</Link>
    <Link to="/">Back to desk</Link>
  </main>;
}`,
  "useStudy.js": `import {useState, useCallback} from "react";
export function useStudy() {
  const [face, setFace] = useState("Question");
  const reveal = useCallback(() => setFace("Answer"), []);
  const restart = useCallback(() => setFace("Question"), []);
  return {face, reveal, restart};
}`,
  "Drill.jsx": `import React, {useState} from "react";
import {Link,useParams} from "react-router";
import {useStudy} from "./useStudy";

function Hint({dismiss, topic}) {
  return <section role="dialog" aria-modal="true">
    <h1>Hint {topic}</h1>
    <button onClick={dismiss}>Resume</button>
  </section>;
}
function Commands({flip, hint}) {
  return <section>
    <button onClick={() => flip()}>Show answer</button>
    <button aria-haspopup="dialog" onClick={hint}>Give me a hint</button>
  </section>;
}
export default function Drill() {
  const {topic} = useParams();
  const {face, reveal, restart} = useStudy();
  const [hint, toggle] = useState(false);
  if (hint) return <Hint topic={topic} dismiss={() => toggle(false)}/>;
  return <main><h1>{face} {topic}</h1>
    {face === "Question" ?
      <Commands flip={reveal} hint={() => toggle(true)}/> :
      <button onClick={restart}>Try again</button>}
    <Link to="/library">All topics</Link>
  </main>;
}`,
};
const states = {"Study desk":"/", Instructions:"/", Library:"/library","Library guide":"/library?view=about",
  "Question stars":"/practice/stars","Answer stars":"/practice/stars","Hint stars":"/practice/stars",
  "Question clouds":"/practice/clouds","Answer clouds":"/practice/clouds","Hint clouds":"/practice/clouds"};
const props = {Astronomy:["Topic","onChoose","Shelves","choose"], Weather:["Topic","onChoose","Shelves","choose"]};
const actions = [
  ["Study desk","Study cards","Library","main.jsx","link"],
  ["Study desk","How it works","Instructions","main.jsx","state-update"],
  ["Study desk","Export scores",null,"main.jsx","disabled"],
  ["Instructions","Understood","Study desk","main.jsx","state-update"],
  ["Library","Back to desk","Study desk","Library.jsx","link"],
  ["Library","About this library","Library guide","Library.jsx","link"],
  ["Library guide","Close guide","Library","Library.jsx","router"],
  ["Library guide","Exit guide","Study desk","Library.jsx","link"],
  ...[["Astronomy","stars"],["Weather","clouds"]].flatMap(([label,topic])=>[
    ["Library",label,"Question "+topic,"Library.jsx","router","{title}"],
    ["Question "+topic,"Show answer","Answer "+topic,"Drill.jsx","state-update"],
    ["Question "+topic,"Give me a hint","Hint "+topic,"Drill.jsx","state-update"],
    ["Hint "+topic,"Resume","Question "+topic,"Drill.jsx","state-update"],
    ["Answer "+topic,"Try again","Question "+topic,"Drill.jsx","state-update"],
    ["Question "+topic,"All topics","Library","Drill.jsx","link"],
    ["Answer "+topic,"All topics","Library","Drill.jsx","link"],
  ]),
];

export function independent() {
  const edges = actions.map(([from,label,to,file,effect,marker=label],i)=>{
    const lines=files[file].split("\n");
    const matches=lines.flatMap((line,n)=>line.includes(">"+marker+"<")?[n]:[]);
    assert.equal(matches.length,1,label);
    const line=matches[0]+1, column=lines[line-1].search(/<(button|Link)\b/)+1;
    assert(column>0);
    return {id:"independent-"+(i+1),from,label,to,effect,file,line,column};
  });
  return {group:"independent",files,states,props,edges,reads:{Library:"/api/topics"},
    mocks:[{url:"/api/topics",json:[{title:"Astronomy",code:"stars"},{title:"Weather",code:"clouds"}]}]};
}
