import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElementAnalyzer } from "@app-storyboard/core/analyze-elements";
import { encodeSourceId, sourceFingerprint } from "@app-storyboard/core/source-id";
import { createBrowserRouterAdapter } from "../packages/core/dist/browser-router.js";
import { routeInventory } from "../packages/core/dist/route-inventory.js";

async function fixture(t, code) {
  const root = await mkdtemp(join(tmpdir(), "handler-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.tsx"), code);
  const fingerprint = sourceFingerprint(code);
  const token = (start) => {
    assert.ok(code.includes(start), start);
    return encodeSourceId("main.tsx", code.indexOf(start), fingerprint);
  };
  const analyze = createElementAnalyzer(root, (path, url) => path === "/saved" ? new URL(path, url) : undefined);
  return (name, ancestors = [], overrides = {}) => analyze([{
    name, id: name, token: token(`<button id="${name}"`), nativeButton: true, dataControl: true,
    branch: "[]", ancestors: ancestors.map(token), ...overrides,
  }], new URL("http://localhost/"))[0];
}

test("traces a prop through a memoized hook and checks each nested predicate before opening a dialog", async (t) => {
  const inspect = await fixture(t, `
    import { memo, useState, useCallback as cache } from "react";
    function same(a,b) { return a.id === b.id; }
    function unsafe() { return fetch("/items", { method: "POST" }); }
    function useFilters() {
      const [items, setItems] = useState([]);
      const select = cache(item => {
        if (!items.some(other => same(other, item))) setItems([item]);
      }, [items]);
      const save = cache(() => {setItems(items.filter(other => unsafe(other)))}, [items]);
      return {select, save, close: cache(() => setItems([]), [])};
    }
    const Card = memo(function Card({pick, persist}) {
      return <><button id="pick" onClick={() => pick?.({id: 1})} />
        <button id="save" onClick={() => persist()} /></>;
    });
    function App() {
      const {select: open, save, close} = useFilters();
      return <><Card pick={open} persist={save}/>
        <button id="close" onClick={() => close()}/>
        <button id="unknown" onClick={() => { close(); unverified(); }} /></>;
    }
  `);
  const pick = inspect("pick");
  assert.equal(pick.action?.dataAction, "state");
  assert.ok(pick.callGraph.nodes.some(node => node.name === "same"));
  assert.ok(pick.callGraph.edges.some(edge => edge.relation === "prop-callback"));
  assert.ok(pick.callGraph.edges.some(edge => edge.relation === "returns-handler"));
  assert.equal(inspect("close").action?.dataAction, "state");
  assert.equal(inspect("unknown").action, undefined);
  assert.equal(inspect("save").action, undefined);
});

test("only accepts locally proven pointer markers and touch-only overlays for a mouse click", async (t) => {
  const inspect = await fixture(t, `
    import {useCallback, useState} from "react";
    const focus = {
      onPointerDownCapture: e => { e.currentTarget.dataset.pointer = "true"; },
      onKeyDownCapture: e => { delete e.currentTarget.dataset.pointer; }
    };
    const mixed = { onPointerDownCapture: e => { e.currentTarget.dataset.pointer = "true"; send(); } };
    const clicked = { onClick: () => write() };
    const mutable = { onTouchStart: swipe };
    mutable.onClick = write;
    function useSwipe() {
      const [phase, setPhase] = useState("idle");
      const end = useCallback((event) => {
        if (event.currentTarget !== event.target) return;
        if (phase === "settling") setPhase("idle");
      }, [phase]);
      return {end};
    }
    function useOverlay() {
      const {end} = useSwipe();
      const handlers = useCallback(active => {
        if (!active) return {};
        return {onTouchStart: swipe, onTouchMove: move, onTouchEnd: stop, onTransitionEnd: end};
      }, []);
      const danger = useCallback(active => {
        if (active) return {onClickCapture: write};
        return {onTouchStart: swipe};
      }, []);
      return {handlers, danger};
    }
    function App() {
      const {handlers, danger} = useOverlay();
      const [mode, setMode] = useState("list");
      return <main {...focus}><section {...handlers(true)}>
        <button id="tab" aria-pressed={mode==="search"} onClick={() => setMode("search")} />
        <button id="save" onClick={() => { setMode("list"); save(); }} />
      </section><div {...mixed}/><div {...clicked}/><div {...mutable}/><div {...danger(true)}/><aside {...unknown}/></main>
    }
  `);
  const guarded = ["<section", "<main"];
  assert.equal(inspect("tab", guarded).action?.dataAction, "state");
  assert.equal(inspect("save", guarded).action, undefined);
  for (const ancestor of ["<div {...mixed", "<div {...clicked", "<div {...mutable", "<div {...danger", "<aside"]) {
    assert.equal(inspect("tab", [ancestor]).action, undefined, ancestor);
  }
});

test("rejects overwritten hook members and functions with alternate returns", async (t) => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    function useAmbiguous() {
      const [v, update] = useState(false);
      if (v) return { open: write };
      return { open: () => update(true) };
    }
    function useComputed() {
      const [v, update] = useState(false);
      return { open: () => update(true), [key]: write };
    }
    function App() {
      const {open} = useAmbiguous();
      const {open: other} = useComputed();
      return <><button id="early" onClick={open} /><button id="computed" onClick={other} /></>
    }
  `);
  assert.equal(inspect("early").action, undefined);
  assert.equal(inspect("computed").action, undefined);
});

test("resolves an unchanged rest prop through a list, rejecting overwritten and mutated props", async t => {
  const inspect = await fixture(t, `
    import { useState } from "react";
    function Tile({onSelect}) { return <button id="tile" onClick={() => onSelect(1)} />; }
    function Control({onSelect}) { return <button id="control" onClick={() => onSelect(1)} />; }
    function Other({onSelect}) { return <button id="other" onClick={() => onSelect(1)} />; }
    function List({items,...props}) {
      return items.map(item => <Tile item={item} {...props} />);
    }
    function Bad({items,...props}) {
      props.onSelect = write;
      return <Control {...props}/>;
    }
    function Mixed(props) { return <Other {...props} {...overrides}/>; }
    function App() {
      const [selected, setSelected] = useState(null);
      const select = id => setSelected(id);
      return <><List items={[1]} onSelect={select}/><Bad onSelect={select}/><Mixed onSelect={select}/></>;
    }
  `);
  assert.equal(inspect("tile").action?.dataAction, "state");
  assert.equal(inspect("control").action, undefined);
  assert.equal(inspect("other").action, undefined);
});

test("recognizes local replace navigation with an unambiguous browser/hash router alias", async t => {
  const inspect = await fixture(t, `
    import { useNavigate } from "react-router";
    function App() {
      const navigate = useNavigate();
      return <><button id="saved" onClick={() => navigate("/saved",{replace:true})} />
        <button id="unknown" onClick={() => navigate("/unknown",{replace:true})} />
        <button id="effect" onClick={() => navigate("/saved",{replace:send()})} />
        <button id="outside" onClick={() => navigate("//example.org",{replace:true})} /></>;
    }
  `);
  assert.equal(inspect("saved").action?.expectedUrl, "http://localhost/saved");
  for (const item of ["unknown", "effect", "outside"]) assert.equal(inspect(item).action, undefined);
  const root = await mkdtemp(join(tmpdir(), "handler-router-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.html"), '<script type="module" src="/main.tsx"></script>');
  await writeFile(join(root, "main.tsx"), `
    import { BrowserRouter, HashRouter, Route, Routes } from "react-router";
    const SAVED = "/saved";
    function App() {
      const Router = mobile ? HashRouter : BrowserRouter;
      return <Router><Routes><Route path={SAVED} element={wrap(<Saved/>)}/></Routes></Router>;
    }
  `);
  const router = await createBrowserRouterAdapter(root, await routeInventory(root));
  const url = new URL("http://localhost/");
  assert.equal(router.navigationTarget("/saved",url)?.href, "http://localhost/saved");
  for (const path of ["/unknown", "//example.org", "/\\example.org"]) assert.equal(router.navigationTarget(path,url), undefined);
});

test("checks every timer callback before accepting a local notification and selection update", async t => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    import {create} from "zustand";
    let timer = null;
    let badTimer = null;
    const useToast = create(set => ({
      show: (delay = 1800) => {
        if (timer) { clearTimeout(timer); timer = null; }
        set({visible: true});
        timer = setTimeout(() => {
          set({visible: false});
          timer = setTimeout(() => { set({message: null}); timer = null; }, 240);
        }, delay);
      },
      send: () => {
        set({visible: true});
        badTimer = setTimeout(() => {
          set({visible: false});
          badTimer = setTimeout(() => { fetch("/api", { method: "POST" }); }, 1);
        }, 100);
      }
    }));
    function App() {
      const [region,setRegion] = useState(null);
      const show = useToast(s => s.show);
      const send = useToast(s => s.send);
      return <><button id="region" onClick={() => region ? show() : setRegion("a")}/>
        <button id="send" onClick={() => region ? send() : setRegion("a")}/>
        <button id="deferred" onClick={() => {setRegion("b"); setTimeout(callback, 100)}}/>
        <button id="storage" onClick={() => {setRegion("c"); window.value = null}}/></>;
    }
  `);
  assert.equal(inspect("region").action?.dataAction, "state");
  for (const name of ["send","deferred","storage"]) assert.equal(inspect(name).action, undefined);
});

test("a backdrop guard must exclude every child click before calling a handler", async t => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    function App() {
      const [open, set] = useState(true);
      return <>
        <section onClick={e => { if (e.target === e.currentTarget) close(); }}/>
        <aside onClick={e => { if (e.target !== e.currentTarget) send(); }}/>
        <div onClick={e => { if (e.target === e.currentTarget) close(); else send(); }}/>
        <main onClick={e => { send(); if (e.target === e.currentTarget) close(); }}/>
        <button id="close" onClick={() => set(false)}/>
      </>;
    }`);
  assert.equal(inspect("close", ["<section"]).action?.dataAction, "state");
  for (const tag of ["<aside", "<div", "<main"]) assert.equal(inspect("close", [tag]).action, undefined);
});
