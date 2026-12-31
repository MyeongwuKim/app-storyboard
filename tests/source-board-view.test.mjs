import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

test("flow nodes never join a close callback from a different mounted instance",async ()=>{
  const mod=await build({entryPoints:["packages/viewer/src/source-board-index.ts"],format:"esm",bundle:true,write:false});
  const {surfaceKey}=await import("data:text/javascript;base64,"+Buffer.from(mod.outputFiles[0].contents).toString("base64"));
  const sites=[10,20].map(line=>({file:"panel.tsx",line,column:2}));
  const group={page:{id:"/"},components:[{calls:sites.map(source=>({name:"Panel",source}))}]};
  const action=(id,via)=>({target:"Panel",source:{file:"button.tsx",line:5,column:1},id,via});
  const first=surfaceKey(group,action("open",[sites[0]]));
  assert.equal(first,surfaceKey(group,action("close",[sites[0]])));
  assert.notEqual(first,surfaceKey(group,action("close",[sites[1]])));
  assert.notEqual(first,surfaceKey(group,action("uncertain",[])));
});
