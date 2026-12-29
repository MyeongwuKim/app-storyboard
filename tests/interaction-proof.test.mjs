import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analyzeProject, startProject } from "./support/project.mjs";
import { coverageReport } from "@app-storyboard/core/exploration-stats";

test("loading the linked document does not prove a click, and a scenario proves just the target it clicked", async t => {
  const app = await startProject(t, { "index.html": '<h1>Home</h1><a href="/other.html">Read</a><a id="open" href="/other.html">Show</a>',
    "other.html": "<h1>Other</h1>" });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    scenarios: [{ name: "Open", startUrl: "/", steps: [{ label: "Show", selector: "#open", expect: { url: "/other.html" } }] }],
  }));
  const { manifest } = await analyzeProject(app);
  assert.equal(manifest.transitions.filter(t => t.trigger === "scenario-click").length, 1);
  const rows = manifest.exploration.events;
  assert.equal(rows.filter(e => e.status === "verified").length, 1);
  assert.equal(rows.find(e => e.status === "verified").name, "Show");
  assert.equal(coverageReport(manifest).events.done, 1);
});

test("scenario navigation accepts default dates on a hash route and records missed steps", async t => {
  const app = await startProject(t, { "index.html": `<main>Archive<button onclick="location.hash='/search?q=books&date=today';this.textContent='Result'">Search</button></main>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    startUrls: ["/#/archive"], scenarios: [{ name: "Search", startUrl: "/#/archive", steps: [
      { label: "Search", selector: "button", expect: { url: "/#/search?q=books", text: ["Result"] } },
      { label: "Missing", selector: "#missing", expect: { text: ["Detail"] } },
    ] }],
  }));
  const { manifest } = await analyzeProject(app);
  assert.equal(manifest.transitions.filter(t => t.trigger === "scenario-click").length, 1);
  assert.deepEqual(coverageReport(manifest).scenarios, { done: 1, total: 2 });
});

test("the configured collection must actually load, be held or fail before a matching state is accepted", async t => {
  const document = "query Favorites { favorites { title } }";
  const app = await startProject(t, { "index.html": `<h1>Saved</h1><main><progress></progress></main>
    <script type="module">
      const response = await fetch("/graphql", {method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({query:${JSON.stringify(document)},operationName:"Favorites"})});
      const {data,errors} = await response.json();
      document.querySelector("main").innerHTML = errors ? "<span role='alert'>Error</span>" :
        data.favorites.length ? "<article>Item</article>" : "<p>Empty</p>";
    </script>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    network: { graphqlMocks: [{ url: "/graphql", operationName: "Favorites", document, json: { data: { favorites: [] } } }] },
    readiness: { screens: [{ path: "/", requiredGraphql: ["Favorites"], visible: ["main"], hidden: ["progress", "[role=alert]"] }] },
    collectionVariants: [{ path: "/", operationName: "Favorites", populated: { visible: ["article"], item: { title: "Item" } },
      empty: { visible: ["p"] }, loading: { visible: ["progress"] }, error: { visible: ["[role=alert]"] } }],
  }));
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(manifest.collectionChecks.map(row => [row.variant, row.status]),
    ["populated", "empty", "loading", "error"].map(variant => [variant, "verified"]));
  assert.equal(new Set(manifest.collectionChecks.map(row => row.endpoint.stateId)).size, 4);
  assert.equal(manifest.transitions.length, 0);
});

test("a bounded document scroll can open a data-backed modal over a verified list", async t => {
  const { storyboard } = await import("@app-storyboard/vite-plugin");
  const { html } = await import("./support/project.mjs");
  const app = await startProject(t, { "index.html": html,
    "main.tsx": `import React,{useState} from "react";import {createRoot} from "react-dom/client";
    function App() {
      const [title,select]=useState("");
      return <main><h1 id="list">Saved</h1><div style={{height:1620}}>List body</div>
        {["Book"].map(item=><button key={item} onClick={()=>select(item)}>{item}</button>)}
        {title && <div role="dialog" aria-modal="true"><h2>Details for {title}</h2></div>}
      </main>
    }
    createRoot(document.getElementById("root")).render(<App/>);`,
    "app-storyboard.config.json": JSON.stringify({ readiness: { screens: [{ path: "/", visible: ["#list"] }] } }),
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  assert.ok(manifest.transitions.some(t => t.trigger === "element-click" && t.label === "Book"));
  assert.equal(manifest.exploration.events.find(row => row.name === "Book").status, "verified");
});

test("preserves source controls when an overlay and a direct visit have different inactive backgrounds", async t => {
  const app = await startProject(t, { "index.html": `<section id="home"><h1>Home</h1><button id="go">Go</button></section>
    <script>
    function show() {
      const home=document.querySelector("#home");
      if(location.hash==="#/list") home.remove(); else home.inert=true;
      location.hash="/list";
      document.body.insertAdjacentHTML("beforeend",'<main><h1>List</h1><button id="open">Open</button></main>');
      document.querySelector("#open").onclick=()=>document.querySelector("main").insertAdjacentHTML("beforeend","<div>Details</div>");
    }
    if(location.hash==="#/list") show(); else document.querySelector("#go").onclick=show;
    </script>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({ startUrls: ["/#/home","/#/list"],
    scenarios: [{ name: "List", startUrl: "/#/home", steps: [
      { label: "Go", selector: "#go", expect: { url: "/#/list", text: ["List"] } },
      { label: "Open", selector: "#open", expect: { text: ["Details"] } },
    ] }] }));
  const { manifest } = await analyzeProject(app);
  const list = manifest.screens.find(s => s.pathname === "/list").instances[0].states[0];
  assert.equal(list.elements[0].id, "element-1");
  const open = manifest.transitions.find(t => t.label === "Open");
  assert.equal(open.elementId, list.elements[0].id);
  assert.deepEqual(manifest.scenarioChecks, {done:2,total:2});
});

test("a previously successful operation does not validate a blocked filtered read with the same name", async t => {
  const app = await startProject(t, { "index.html": `<main><h1>List</h1><button id="filter">Filter</button></main><script type="module">
    const read = query => fetch("/graphql", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({query, operationName:"List"}) });
    await read("query List { entries { id } }");
    document.querySelector("button").onclick=async () => {
      document.querySelector("button").textContent="Filtered";
      await read("query List { entries(pending:true) { id } }").catch(()=>{});
    };
    </script>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    network: { graphqlMocks: [{ url: "/graphql", operationName: "List", document:"query List { entries { id } }", json: { data: { entries: [] } } }] },
    readiness: { maxWaitMs: 700, screens: [{path:"/",requiredGraphql:["List"]}] },
    scenarios: [{ name:"Filter", startUrl:"/", steps:[{selector:"#filter",label:"Pending",expect:{text:["Filtered"]}}] }],
  }));
  const { manifest } = await analyzeProject(app);
  assert.equal(manifest.transitions.length, 0);
  assert.deepEqual(manifest.scenarioChecks, { done: 0, total: 1 });
  assert.ok(manifest.diagnostics.some(x => x.code === "scenario-step" && x.message.includes("not registered")));
});

test("reports six independent checks, including real transitions to an already captured screen", () => {
  const from = { screenId:"a", instanceId:"i", stateId:"initial" };
  const to = { screenId:"b", instanceId:"j", stateId:"initial" };
  const url = "http://localhost/b";
  const events = ["first","second"].map(elementId=>({ from, to, elementId, expectedUrl: url, status:"verified", cause:"duplicate" }));
  const run = { screens:[], transitions:[{from,to,trigger:"direct-url",href:url},{from,to,elementId:"first",trigger:"element-click"}],
    exploration:{events} };
  const report = coverageReport(run);
  assert.deepEqual(report.quality.connections, {done:1,total:2});
  assert.deepEqual(report.quality.interactions, {done:1,total:2});
  assert.equal(Object.keys(report.quality).length,6);
  assert.equal(report.quality.states.total,0);
  assert.equal(report.partial,true);
});

test("a fixed layer without modal markup cannot trigger an automatic click on the covered list", async t => {
  const { storyboard } = await import("@app-storyboard/vite-plugin");
  const { html } = await import("./support/project.mjs");
  const app = await startProject(t, { "index.html": html,
    "main.tsx": `import React,{useState} from "react";import {createRoot} from "react-dom/client";
    function App() {
      const [active,show]=useState(false);
      return <main><h1>List</h1>
        <button aria-haspopup="dialog" onClick={()=>show(true)}>Behind</button>
        <div style={{position:"fixed",inset:0,background:"white"}}>Details</div>
        {active && <h2>Unexpected action</h2>}</main>
    }
    createRoot(document.getElementById("root")).render(<App/>);` }, {plugins:[storyboard()]});
  const { manifest } = await analyzeProject(app);
  const row = manifest.exploration.events.find(e => e.name === "Behind");
  assert.equal(row.cause,"selector");
  assert.equal(row.status,"blocked");
  assert.equal(manifest.transitions.length,0);
});

test("explicit local tab pairs require actual active-link changes, including return direction", async t => {
  const app = await startProject(t, {
    "index.html": '<h1>First</h1><nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>',
    "next.html": '<h1>Next</h1><nav><a href="/">First</a><a aria-current="page" href="/next.html">Next</a></nav>',
    "app-storyboard.config.json": JSON.stringify({ startUrls:["/", "/next.html"],
      navigation: { verifyTabs:[{startUrl:"/",href:"/"},{startUrl:"/next.html",href:"/next.html"}] } }),
  });
  const {manifest} = await analyzeProject(app);
  assert.deepEqual(manifest.scenarioChecks,{done:2,total:2});
  const clicks=manifest.transitions.filter(t=>t.trigger==="scenario-click" && t.elementId);
  assert.equal(clicks.length,2);
  assert.deepEqual(clicks[0].from, clicks[1].to);
  assert.deepEqual(clicks[0].to, clicks[1].from);
});

test("opted-in entry tabs prove each visible configured destination, including an active parent", async t => {
  const app = await startProject(t, {
    "index.html": '<h1>First</h1><nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>',
    "next.html": '<h1>Next</h1><nav><a href="/">First</a><a aria-current="page" href="/next.html">Next</a></nav>',
    "detail.html": '<h1>Detail</h1><nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>',
    "modal.html": '<h1>Modal</h1><nav><a hidden href="/">First</a><a target="_blank" href="/next.html">Next</a></nav>',
    "app-storyboard.config.json": JSON.stringify({ startUrls:["/", "/next.html", "/detail.html", "/modal.html"],
      navigation: { verifyFromEntries:true, verifyTabs:[{startUrl:"/",href:"/"},{startUrl:"/next.html",href:"/next.html"}] } }),
  });
  const {manifest} = await analyzeProject(app);
  assert.deepEqual(manifest.scenarioChecks,{done:4,total:4});
  const detail=manifest.screens.find(s=>s.pathname==="/detail.html");
  const clicks=manifest.transitions.filter(t=>t.from.screenId===detail.id && t.trigger==="scenario-click" && t.elementId);
  assert.equal(new Set(clicks.map(t=>t.to.screenId)).size,2);
});

test("a repeated button label cannot credit the wrong source list after replay", async t => {
  let visits = 0;
  const app=await startProject(t, {
    "index.html": '<h1>Item</h1><button onclick="document.body.innerHTML=\'<h2>Details</h2>\'">Show</button>',
    "app-storyboard.config.json":JSON.stringify({scenarios:[{name:"Show",startUrl:"/",steps:[
      {label:"Details",selector:"button",expect:{visible:["h2"]}}
    ]}]}),
  }, {plugins:[{name:"changing-item", transformIndexHtml(html) { return html.replace(">Item<", ">Item " + (++visits) + "<"); }}]});
  const {manifest}=await analyzeProject(app);
  assert.equal(manifest.scenarioChecks.done,0);
  assert.equal(manifest.transitions.length,0);
  assert.equal(manifest.screens[0].instances[0].states.length,1);
});

test("a shared calendar step retains its actual date query even when the direct entry looks identical", async t => {
  const select = {label:"Calendar", selector:"#calendar", expect:{url:"/#/calendar", visible:["#close"]}};
  const app = await startProject(t, {
    "index.html": `<main></main><script>
      const main = document.querySelector("main");
      function render() {
        if (location.hash.startsWith("#/calendar")) {
          main.innerHTML = '<h1>Calendar</h1><button id="today">Today</button><button id="close">Close</button>';
          main.querySelectorAll("button").forEach(button => button.onclick = () => location.hash = "/home");
        } else {
          main.innerHTML = '<h1>Home</h1><button id="calendar">Calendar</button>';
          document.querySelector("#calendar").onclick = () => location.hash = "/calendar?date=today";
        }
      }
      window.onhashchange = render;
      render();
    </script>`,
    "app-storyboard.config.json": JSON.stringify({ startUrls:["/#/home","/#/calendar"],
      scenarios:["today","close"].map(name => ({name, startUrl:"/#/home", steps:[select,
        {label:name, selector:"#"+name, expect:{url:"/#/home",visible:["#calendar"]}}]})) }),
  });
  const {manifest} = await analyzeProject(app);
  assert.deepEqual(manifest.scenarioChecks,{done:4,total:4});
  const states = manifest.screens.find(s => s.pathname === "/calendar").instances[0].states;
  assert.equal(states.length,2);
  for (const label of ["today","close"]) {
    const {from} = manifest.transitions.find(t => t.label === label);
    assert.equal(new URL(states.find(state => state.id === from.stateId).url).hash, "#/calendar?date=today");
  }
});

test("entry tab verification ignores the same href marked current only in a secondary menu", async t => {
  const first = '<nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>';
  const app = await startProject(t, {
    "index.html": "<h1>First</h1>" + first,
    "detail.html": "<h1>Detail</h1>" + first,
    "next.html": `<h1>Next</h1><nav><a href="/">First</a><a href="/next.html">Next</a></nav>
      <main><nav><a aria-current="page" href="/next.html">Secondary</a></nav></main>`,
    "app-storyboard.config.json": JSON.stringify({ startUrls: ["/", "/next.html", "/detail.html"],
      readiness: { maxWaitMs: 900 },
      navigation: { verifyFromEntries: true, verifyTabs: [{ startUrl: "/", href: "/" }, { startUrl: "/next.html", href: "/next.html" }] } }),
  });
  const { manifest } = await analyzeProject(app);
  const path = endpoint => manifest.screens.find(s => s.id === endpoint.screenId).pathname;
  const clicks = manifest.transitions.filter(e => e.trigger === "scenario-click");
  assert.ok(clicks.some(e => path(e.from) === "/detail.html" && path(e.to) === "/" && e.elementId));
  assert.deepEqual(clicks.filter(e => path(e.to) === "/next.html").map(e => path(e.from)), []);
});

test("entry tab verification rejects a role gate that appears only when replaying the source", async t => {
  const menu = '<nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>';
  let loads = 0;
  const app = await startProject(t, {
    "index.html": "<h1>First</h1>" + menu,
    "next.html": '<h1>Next</h1><nav><a href="/">First</a><a aria-current="page" href="/next.html">Next</a></nav>',
    "changed.html": '<h1 class="public">Changing</h1>' + menu,
    "restricted.html": '<h1 class="locked">Restricted</h1>' + menu,
    "app-storyboard.config.json": JSON.stringify({ startUrls: ["/", "/next.html", "/changed.html", "/restricted.html"],
      readiness: { screens: ["/changed.html", "/restricted.html"].map(path => ({ path, roleGate: ".locked" })) },
      navigation: { verifyFromEntries: true, verifyTabs: [{ startUrl: "/", href: "/" }, { startUrl: "/next.html", href: "/next.html" }] } }),
  }, { plugins: [{ name: "local-role-change", transformIndexHtml(html, context) {
    // 본문과 탭 순서는 같지만 두 번째 방문부터 앱에 설정된 권한 제한 표시가 나타난다.
    if (context.path === "/changed.html" && ++loads > 1) return html.replace('class="public"', 'class="locked"');
  } }] });
  const { manifest } = await analyzeProject(app);
  assert.ok(loads > 1);
  const screen = path => manifest.screens.find(s => s.pathname === path);
  assert.equal(screen("/restricted.html").instances[0].states[0].access, "role-required");
  assert.equal(screen("/changed.html").instances[0].states[0].access, undefined);
  const clicks = manifest.transitions.filter(e => e.trigger === "scenario-click");
  assert.ok(clicks.some(e => e.from.screenId === screen("/").id && e.to.screenId === screen("/next.html").id));
  for (const path of ["/restricted.html", "/changed.html"]) {
    assert.equal(clicks.some(e => e.from.screenId === screen(path).id), false, path);
  }
});

test("mockQuery requires the requested date to match one destination date even when the details look identical", async t => {
  const operation = "DailyLogByDate";
  const document = "query DailyLogByDate($dateKey: String!) { dailyLog(dateKey: $dateKey) { doneCount todoCount } }";
  const selected = "2026-12-26";
  const other = "2026-12-24";
  const destination = "/#/date-tasks?date=" + selected;
  const cases = [
    { name: "matching", dateKey: selected, url: destination },
    { name: "mismatched", dateKey: other, url: destination },
    { name: "duplicate", dateKey: selected, url: destination + "&date=" + selected },
  ];
  // 두 날짜의 완료율을 같게 두고 클릭 뒤의 모의 조회 변수만으로 잘못된 날짜를 구분한다.
  const app = await startProject(t, {
    "index.html": `<main><h1>Calendar</h1></main><script type="module">
      for (const { name, dateKey, url } of ${JSON.stringify(cases)}) {
        const button = document.createElement("button");
        button.id = button.textContent = name;
        button.onclick = async () => {
          const response = await fetch("/graphql", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: ${JSON.stringify(document)}, operationName: "${operation}", variables: { dateKey } }) });
          const { data: { dailyLog } } = await response.json();
          location.hash = new URL(url, location.href).hash;
          document.querySelector("h1").textContent = "Completed " + dailyLog.doneCount + "/" + dailyLog.todoCount;
        };
        document.querySelector("main").append(button);
      }
    </script>`,
    "app-storyboard.config.json": JSON.stringify({
      startUrls: ["/#/calendar"], readiness: { maxWaitMs: 900 },
      network: { graphqlMocks: [selected, other].map(dateKey => ({
        operationName: operation, document, url: "/graphql", variables: { dateKey },
        json: { data: { dailyLog: { doneCount: 3, todoCount: 3 } } },
      })) },
      scenarios: cases.map(({ name, url }) => ({ name, startUrl: "/#/calendar", steps: [{
        selector: "#" + name, label: name, requiredOperations: [operation],
        expect: { url, text: ["Completed 3/3"], mockQuery: [{ operation, variable: "dateKey", param: "date" }] },
      }] })),
    }),
  });
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(manifest.scenarioChecks, { done: 1, total: 3 });
  assert.deepEqual(manifest.transitions.filter(edge => edge.trigger === "scenario-click").map(edge => edge.label), ["matching"]);
  for (const name of ["mismatched", "duplicate"]) {
    assert.ok(manifest.diagnostics.some(row => row.code === "scenario-step" && row.message.startsWith(name + " · ") &&
      row.message.includes("The selected fixture did not match the destination: DailyLogByDate")), name);
  }
});

test("header links cannot replace tab checks to the same URL on roots or nested screens", async t => {
  const page = '<h1>Origin</h1><header><a href="/next.html">Back</a></header>' +
    '<nav><a aria-current="page" href="/">First</a><a href="/next.html">Next</a></nav>';
  const app = await startProject(t, {
    "index.html": page, "detail.html": page,
    "next.html": '<h1>Next</h1><nav><a href="/">First</a><a aria-current="page" href="/next.html">Next</a></nav>',
    "app-storyboard.config.json": JSON.stringify({
      startUrls: ["/", "/next.html", "/detail.html"],
      scenarios: ["/", "/detail.html"].map(startUrl => ({ startUrl, name: "Back " + startUrl,
        steps: [{ label: "Back", selector: "header a", expect: { url: "/next.html" } }] })),
      navigation: { verifyFromEntries: true, verifyTabs: [{ startUrl: "/", href: "/" }, { startUrl: "/next.html", href: "/next.html" }] },
    }),
  });
  const { manifest } = await analyzeProject(app);
  const path = endpoint => manifest.screens.find(screen => screen.id === endpoint.screenId).pathname;
  for (const from of ["/", "/detail.html"]) {
    const edges = manifest.transitions.filter(edge => edge.trigger === "scenario-click" &&
      path(edge.from) === from && path(edge.to) === "/next.html");
    assert.deepEqual(edges.map(edge => edge.elementId).sort(), ["element-1", "element-3"]);
  }
});

test("entry tabs reject pointer handlers, unsafe ancestors, spreads and active callbacks on router links", async t => {
  const { html } = await import("./support/project.mjs");
  const { storyboard } = await import("@app-storyboard/vite-plugin");
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter, Link, useLocation} from "react-router";
function Page() {
  const {pathname} = useLocation();
  const send = () => fetch("/blocked", {method:"POST"});
  const current = pathname === "/next" ? "page" : undefined;
  return <main><h1>{pathname}</h1><nav>
    <Link to="/" aria-current={!current ? "page" : undefined}>Home</Link>
    {pathname === "/ancestor" ? <span onPointerDown={send}><Link to="/next" onClick={false ? send : undefined}>Next</Link></span> :
      pathname === "/pointer" ? <Link to="/next" onPointerDown={send}>Next</Link> :
      pathname === "/spread" ? <Link to="/next" {...{onMouseDown:send}}>Next</Link> :
      <Link to="/next" aria-current={current} onClick={pathname === "/active" ? send : undefined}>Next</Link>}
  </nav></main>;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Page/></BrowserRouter>);`,
    "app-storyboard.config.json": JSON.stringify({ startUrls: ["/", "/next", "/pointer", "/ancestor", "/spread", "/active", "/safe"],
      navigation: { selector: "nav", verifyFromEntries: true, verifyTabs: [{ startUrl: "/", href: "/" }, { startUrl: "/next", href: "/next" }] } }),
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  const path = endpoint => manifest.screens.find(screen => screen.id === endpoint.screenId).pathname;
  const entries = manifest.transitions.filter(edge => edge.trigger === "scenario-click" && path(edge.to) === "/next")
    .map(edge => path(edge.from)).sort();
  assert.deepEqual(entries, ["/", "/safe"]);
  assert.ok(!manifest.screens.some(screen =>
    screen.instances.some(instance => instance.states.some(state => state.network?.blocked.some(req => new URL(req.url).pathname === "/blocked")))));
});
