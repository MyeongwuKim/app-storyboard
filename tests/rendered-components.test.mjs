import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { startProject, analyzeProject, html, openViewer } from "./support/project.mjs";
import { analysisRunSchema } from "@app-storyboard/core/result";

test("runtime component paths follow the committed visible tree per frame and retain only prop kinds", async t => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `
    import React, {useState, useEffect} from "react";
    import {createRoot} from "react-dom/client";
    function Row({item,onOpen}) { return <button onClick={onOpen}>{item.title}</button> }
    function Rows({items,open}) { return <main>{items.map(item =>
      <Row key={item.title} item={item} onOpen={open} token={item.hidden} {...{["private"+item.title]:true}} />)}</main> }
    function Hidden() { return <span hidden>Inactive</span> }
    function Private() { return <span data-storyboard-private>Private</span> }
    function App() {
      const [ready,setReady]=useState(false);
      const [open,setOpen]=useState(false);
      useEffect(()=>{ setReady(true) },[]);
      return ready && <><Hidden/><Private/><Rows items={["A","B"].map(title=>({title,hidden: "private-" + title}))}
        open={()=>setOpen(true)} />{open && <Dialog/>}</>
    }
    function Dialog() {return <section role="dialog" aria-modal="true">Dialog open</section>}
    createRoot(document.getElementById("root")).render(<App/>);`,
    "app-storyboard.config.json": JSON.stringify({scenarios:[{name:"Choose",startUrl:"/",steps:[
      {label:"First",selector:"button:first-child",expect:{visible:["[role=dialog]"]}}
    ]}]})
  }, {plugins:[storyboard()]});
  const {directory, manifest} = await analyzeProject(app);
  const [initial,next] = analysisRunSchema.parse(manifest).screens[0].instances[0].states;
  const {nodes} = initial.renderedComponents;
  assert.deepEqual(nodes.map(c=>c.name),["App","Rows","Row","Row"]);
  const rows=nodes.filter(n=>n.name==="Row");
  assert.deepEqual(rows.map(c=>c.parent),[1,1]);
  assert.deepEqual(rows.map(c=>c.controls),[["element-1"],["element-2"]]);
  assert.deepEqual(rows[0].props,[{name:"item",kind:"object"},{name:"onOpen",kind:"function",sharedWith:"open"}]);
  assert.ok(!JSON.stringify(nodes).includes("private-"));
  assert.deepEqual(next.renderedComponents.nodes.map(c=>c.name),["App","Dialog"]);

  await t.test("opens each repeated child in the viewer and follows its own button in both languages", async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: {width: 390, height: 844} });
    page.setDefaultTimeout(5000);
    const url = await openViewer(t, directory);
    await page.goto(url + "/?lang=ko&screen=/&panel=props");
    const tree = page.getByRole("region", { name: "컴포넌트 props" });
    await tree.getByText("Rows → Row", {exact:true}).first().waitFor();
    assert.equal(await tree.getByText("Row", {exact:true}).count(), 2);
    await tree.getByText("Row", {exact:true}).last().click();
    await tree.getByRole("button", {name: "코드 흐름 보기 · B ↗"}).waitFor();
    await page.getByRole("combobox", {name:"언어"}).selectOption("en");
    const english = page.getByRole("region", {name: "Component props"});
    const jump = english.getByRole("button", {name: "View code flow · B ↗"});
    await jump.waitFor();
    assert.ok((await english.innerText()).includes("Same reference · Rows.open"));
    assert.ok(await english.evaluate(el => el.scrollWidth <= el.clientWidth));
    await jump.click();
    const detail = page.getByRole("complementary", {name: "Screen details"});
    await detail.getByText("B", {exact:true}).first().waitFor();
    assert.equal(await detail.getByRole("button", {name:"Code flow", exact:true}).getAttribute("aria-pressed"), "true");
    await detail.getByRole("button", {name:"Props", exact:true}).click();
    await english.getByRole("button", {name:"JSX & types"}).click();
    const root = manifest.componentGraph.roots[manifest.screens[0].id][0];
    const name = manifest.componentGraph.components.find(component => component.id === root).name;
    assert.equal(name, "App");
    await english.getByRole("navigation", {name: "Component path"}).getByText(name, {exact:true}).waitFor();
  });
});
