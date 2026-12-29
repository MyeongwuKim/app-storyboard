import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createElementAnalyzer } from "@app-storyboard/core/analyze-elements";
import { encodeSourceId, sourceFingerprint } from "@app-storyboard/core/source-id";

async function analyzer(t, code) {
  const root = await mkdtemp(join(tmpdir(), "callback-paths-"));
  t.after(() => rm(root, { recursive:true, force:true }));
  await writeFile(join(root, "main.tsx"), code);
  const tag = text => {
    const offset = code.indexOf(text);
    assert.notEqual(offset, -1, text);
    return encodeSourceId("main.tsx", offset, sourceFingerprint(code));
  };
  const analyze = createElementAnalyzer(root, (path,url) => new URL(path,url));
  return (source, ancestors, options) => analyze([{
    id:"element-1", name:"Settings", token:tag(source), branch:"[]", ancestors:ancestors.map(tag),
    nativeButton:true, dataControl:true, ...options,
  }], new URL("http://localhost/"))[0];
}

test("a rendered menu item connects its own handler through a renderer prop, without authorizing a click", async t => {
  const inspect = await analyzer(t, `
    import { useState } from "react";
    import { Link, useNavigate } from "react-router-dom";
    function useOpen() {
      const navigate = useNavigate();
      return path => navigate(path);
    }
    function Route({onClick, path, ...other}) {
      const open = useOpen();
      return <Link to={path} {...other} onClick={e => { onClick?.(e); open(path); }} />;
    }
    function Menu({component: Input = "a"}) {
      const Item = Input as any;
      const [tab, setTab] = useState(0);
      const select = () => setTab(1);
      const render = (path, events) => <Item path={path} {...events}/>;
      return <nav>
        <section>{items.map(() => render("/settings",{onClick: () => select()}))}</section>
        <aside>{render("/settings",{onClick: () => persist()})}</aside>
      </nav>;
    }
    function App() {return <div><Menu component={Route}/></div>}
  `);
  const link = ancestors => inspect("<Link", ancestors, {nativeButton:false, dataControl:false, href:"http://localhost/settings"});
  const result = link(["<section", "<nav", "<div"]);
  assert.ok(result.callGraph.nodes.some(n => n.name === "select"));
  assert.ok(result.callGraph.nodes.some(n => n.kind === "state-update"));
  assert.ok(result.callGraph.nodes.some(n => n.kind === "router"));
  assert.ok(result.callGraph.edges.some(e => e.relation === "prop-callback"));
  assert.equal(result.action, undefined);
  assert.equal(result.directBlocked, true);
  const alternate = link(["<aside", "<nav", "<div"]);
  assert.ok(alternate.callGraph.nodes.some(n => n.name === "persist"));
  assert.ok(!alternate.callGraph.nodes.some(n => n.name === "select"));
  const ambiguous = link(["<nav", "<div"]);
  assert.ok(ambiguous.callGraph.nodes.some(n => n.kind === "boundary" && n.name === "onClick"));
  assert.equal(ambiguous.action, undefined);
});

test("a directly returned hook member exposes its handler and state, but not mutated or escaped members", async t => {
  const inspect = await analyzer(t, `
    import { useState, useCallback, useEffect } from "react";
    function useEditor() {
      const [editing, setEditing] = useState(false);
      function toggle() { setEditing(previous => !previous); }
      const close = useCallback(() => setEditing(false), []);
      function save() { setEditing(false); fetch("/save", {method:"POST"}); }
      return {editing, toggle, close, save};
    }
    function useIndirect() {
      const [editing, setEditing] = useState(false);
      function toggle() { setEditing(true); }
      function replace() { this.toggle = send; }
      return {toggle, replace};
    }
    function App() {
      const editor = useEditor();
      const indirect = useIndirect();
      indirect.replace();
      useEffect(() => editor.close(), [editor.editing]);
      const changed = useEditor();
      changed.toggle = send;
      const other = useEditor();
      expose(other);
      return <div>
        <button id="toggle" aria-pressed={editor.editing} onClick={editor.toggle} />
        <button id="close" onClick={editor.close} />
        <button id="save" onClick={editor.save} />
        <button id="indirect" onClick={indirect.toggle} />
        <button id="changed" onClick={changed.toggle} />
        <button id="other" onClick={other.toggle} />
      </div>;
    }
  `);
  const button = id => inspect('<button id="' + id + '"', ["<div"]);
  const toggle = button("toggle");
  assert.equal(toggle.action?.dataAction, "state");
  assert.ok(toggle.callGraph.edges.some(e => e.relation === "returns-handler"));
  assert.ok(toggle.handler.snippet.includes("function toggle"));
  assert.equal(button("close").action?.dataAction, "state");
  assert.ok(button("save").callGraph.nodes.some(n => n.kind === "api"));
  for (const id of ["save","changed","other","indirect"]) assert.equal(button(id).action, undefined, id);
});

test("hook member tracing rejects replaced functions, overridden inline handlers and mutable aliases", async t => {
  const inspect = await analyzer(t, `
    import {useState} from "react";
    function useActions() {
      const [isOpen, setOpen] = useState(false);
      function first() { setOpen(true); }
      first = persist;
      return {first, second: () => setOpen(false)};
    }
    function App() {
      const initial = useActions();
      const altered = useActions();
      altered.second = persist;
      const leaked = useActions();
      const alias = leaked;
      alias.second = persist;
      return <>
        <button id="first" onClick={initial.first}/>
        <button id="second" onClick={altered.second}/>
        <button id="leaked" onClick={leaked.second}/>
      </>;
    }
  `);
  for (const id of ["first", "second", "leaked"]) {
    const result = inspect('<button id="' + id + '"', [], {probe:"widget"});
    assert.equal(result.probe, undefined);
    assert.equal(result.unverified, "safety", id);
    assert.equal(result.action, undefined, id);
  }
});

test("a React reducer dispatch is state evidence, never proof that a handler is safe to execute", async t => {
  const inspect = await analyzer(t, `
    import React, {useReducer as reducer, useState} from "react";
    import {Link} from "react-router";
    const save = (state, value) => { fetch("/save",{method:"POST"}); return value; };
    function Child({send}) { return <button id="child" onClick={() => send("show")}/>; }
    function App({unknown}) {
      const [,send] = reducer(save, false);
      const [,flip] = React.useReducer(unknown, false);
      const [,set] = useState(false);
      return <div>
        <button id="save" onClick={() => send(true)}/>
        <button id="combined" onClick={() => {set(true); flip();}}/>
        <Link to="/panel" onClick={() => send(true)}/>
        <Child send={send}/>
      </div>;
    }
  `);
  for (const id of ["save","combined","child","link"]) {
    const link = id === "link";
    const result = inspect(link ? "<Link" : '<button id="' + id + '"', ["<div"], link ?
      {href:"http://localhost/panel",nativeButton:false,dataControl:false,probe:"link"} : {probe:"widget"});
    assert.ok(result.callGraph.nodes.some(n => n.kind === "state-update" && n.name === (id === "combined" ? "flip" : "send")), id);
    assert.equal(result.action, undefined, id);
    assert.equal(result.unverified, "safety", id);
    assert.match(result.reason, /reducer/i);
  }
});

test("only a single primitive or parameter return proves a local reducer update", async t => {
  const inspect = await analyzer(t, `
    import * as R from "react";
    const select = (state, value) => { return value; };
    let replaceable = (_, value) => value;
    function App() {
      const [,selectTab] = R.useReducer(select, "home");
      const [,open] = R.useReducer(() => true, false);
      const [,persist] = R.useReducer((state, action) => { save(action); return action; }, null);
      const [,deferred] = R.useReducer(async () => true, false);
      const [,defaults] = R.useReducer((state, action=save()) => action, false);
      const [,mutable] = R.useReducer(replaceable, false);
      const [,computed] = R.useReducer((state, action) => action.value, false);
      const [,local] = useReducer(() => true, false);
      return <>
        <button id="select" onClick={() => selectTab("profile")}/>
        <button id="open" onClick={() => open()}/>
        <button id="persist" onClick={() => persist(false)}/>
        <button id="deferred" onClick={() => deferred()}/>
        <button id="defaults" onClick={() => defaults()}/>
        <button id="mutable" onClick={() => mutable(true)}/>
        <button id="computed" onClick={() => computed({value:true})}/>
        <button id="local" onClick={() => local(true)}/>
      </>;
    }
    function useReducer(fn, initial) { return [initial, save]; }
  `);
  const button = id => inspect('<button id="' + id + '"', []);
  for (const id of ["select", "open"]) assert.equal(button(id).action?.dataAction, "state", id);
  for (const id of ["persist","deferred","defaults","mutable","computed"]) {
    const result = button(id);
    assert.equal(result.action, undefined, id);
    assert.equal(result.unverified, "safety", id);
  }
  assert.equal(button("local").action, undefined);
  assert.equal(button("local").callGraph.nodes.some(n => n.kind === "state-update"), false);
});

test("a reducer used as the JSX handler receives an event and stays observation-only", async t => {
  const inspect = await analyzer(t, `
    import {useReducer} from "react";
    function Control({activate}) { return <button id="forwarded" onClick={activate}/>; }
    function App({unknown}) {
      const [,change] = useReducer(unknown, false);
      return <main><button id="direct" onClick={change}/><Control activate={change}/></main>;
    }
  `);
  for (const id of ["direct", "forwarded"]) {
    const item = inspect('<button id="' + id + '"', ["<main"], {probe:"widget"});
    assert.ok(item.callGraph?.nodes.some(n => n.kind === "state-update" && n.name === "change"));
    assert.equal(item.action, undefined);
    assert.equal(item.unverified, "safety");
    assert.match(item.reason, /reducer/i);
  }
});

test("nested reducer callbacks can forward a plain parameter but not getters or event objects", async t => {
  const inspect = await analyzer(t, `
    import { useReducer } from "react";
    function App() {
      const [,send] = useReducer((state, action) => action, "a");
      const choose = value => send(value);
      const read = obj => send(obj.value);
      const defaults = (value = load()) => send(value);
      return <>
        <button id="pass" onClick={() => choose("ok")} />
        <button id="read" onClick={() => read(record)} />
        <button id="defaults" onClick={() => defaults()} />
        <button id="event" onClick={e => send(e)} />
      </>;
    }
  `);
  const button = id => inspect('<button id="' + id + '"', []);
  assert.equal(button("pass").action?.dataAction, "state");
  for (const id of ["read", "defaults", "event"]) assert.equal(button(id).action, undefined, id);
});
