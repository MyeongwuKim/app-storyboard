import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElementAnalyzer } from "@app-storyboard/core/analyze-elements";
import { encodeSourceId, sourceFingerprint } from "@app-storyboard/core/source-id";

async function fixture(t, source) {
  const root = await mkdtemp(join(tmpdir(), "handler-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "app.tsx"), source);
  const analyze = createElementAnalyzer(root, (path, url) => new URL(path, url));
  return (id, name = id) => {
    const offset = source.indexOf(`<button id="${id}"`);
    assert.ok(offset >= 0);
    const token = encodeSourceId("app.tsx", offset, sourceFingerprint(source));
    return analyze([{ id, name, token, nativeButton: true, dataControl: true, branch: "[]", ancestors: [] }],
      new URL("http://localhost/"))[0].action;
  };
}

test("a hook returning an object by reference cannot prove a member is still the initializer", async t => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    function useActions() {
      const [open, setOpen] = useState(false);
      const actions = {show: () => setOpen(true)};
      actions.show = save;
      return actions;
    }
    function App() {
      const {show} = useActions();
      return <button id="mutated" onClick={show} />;
    }`);
  assert.equal(inspect("mutated"), undefined);
});

test("normalized or empty labels cannot hide an ambiguous callback", async t => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    function Item({label, pick}) { return <button id="item" aria-label={label} onClick={pick}/>; }
    function Fallback({label, pick}) { return <button id="fallback" aria-label={label} onClick={pick}>More</button>; }
    function App() {
      const [open,setOpen] = useState(false);
      return <>
        <Item label="Show more" pick={() => setOpen(true)}/>
        <Item label=" Show   more " pick={save}/>
        <Item label="Show less" pick={() => setOpen(false)}/>
        <Fallback label="More" pick={() => setOpen(true)}/>
        <Fallback label="" pick={save}/>
      </>;
    }`);
  assert.equal(inspect("item", "Show more"), undefined);
  assert.equal(inspect("fallback", "More"), undefined);
  assert.equal(inspect("item", "Show less")?.dataAction, "state");
});

test("parameter defaults are evaluated before the handler body, including delegated calls and array predicates", async t => {
  const inspect = await fixture(t, `
    import {useState} from "react";
    import {useNavigate} from "react-router";
    function App() {
      const [open,setOpen] = useState(false);
      const navigate = useNavigate();
      const show = (value = save()) => setOpen(true);
      const close = ({value = (flag = true)}) => setOpen(false);
      return <>
        <button id="call" onClick={() => show()}/>
        <button id="assignment" onClick={() => close({})}/>
        <button id="callback" onClick={() => setOpen([{}].some(({value = save()}) => value))}/>
        <button id="route" onClick={(event, value = save()) => navigate("/home")}/>
        <button id="constant" onClick={(event, value = true) => setOpen(value)}/>
      </>;
    }`);
  for (const name of ["call", "assignment", "callback", "route"]) assert.equal(inspect(name), undefined, name);
  assert.equal(inspect("constant")?.dataAction, "state");
});
