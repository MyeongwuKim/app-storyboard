import assert from "node:assert/strict";
import test from "node:test";
import { prepareGoalContracts } from "../packages/core/dist/goal-contracts.js";
import { graphqlReads } from "../packages/core/dist/graphql-reads.js";
import { networkSettingsSchema } from "@app-storyboard/core/result";

const rest = `type Item = { id:number; title:string };
type Catalog = { items:Item[] };
async function load(){
  const response = await fetch("/catalog");
  const rows:Catalog = await response.json();
  return rows;
}`;
const graph = `type Data = { books: {id:string; name:string}[] };
async function request<T>(query:string) {
 const response = await fetch("/graphql",{method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({query})});
 return (await response.json()).data as T;
}
const loadBooks = () => request<Data>("query Books { books { id name } }");`;
const sources = [{path:"catalog.ts",content:rest},{path:"books.ts",content:graph}];
function prepare(input = {}) {
  return prepareGoalContracts({projectPath:process.cwd(),isolatedExploration:true,goalDirected:true,
    sources,network:networkSettingsSchema.parse({}),...input});
}

test("goal contracts require explicit isolation and preserve configured mock priority", () => {
  for (const flags of [{goalDirected:false},{isolatedExploration:false},{goalDirected:undefined}]) {
    const report = prepare(flags);
    assert.equal(report.network.mocks.length + report.network.graphqlMocks.length,0);
  }
  const network = networkSettingsSchema.parse({mocks:[{url:"/catalog",json:[]}]});
  const report = prepare({network});
  assert.deepEqual(report.network.mocks,network.mocks);
  assert.equal(network.graphqlMocks.length,0);
});

test("fixed typed REST and a source-bound named GraphQL read produce local fixtures with line evidence", () => {
  const {network,diagnostics} = prepare();
  assert.equal(network.mocks.length,1,JSON.stringify(diagnostics));
  assert.equal(network.mocks[0].generated,true);
  assert.equal(typeof network.mocks[0].json.items[0].id,"number");
  assert.equal(typeof network.mocks[0].json.items[0].title,"string");
  assert.equal(network.graphqlMocks.length,1,JSON.stringify(diagnostics));
  const read = graphqlReads(network,value=>value);
  const match = read("/graphql","application/json",JSON.stringify({query:"query Books { books { id name } }"}));
  assert.equal(match.mock.generated,true);
  assert.equal(typeof match.mock.json.data.books[0].name,"string");
  assert.equal(read("/graphql","application/json",JSON.stringify({query:"mutation Books { books { id name } }"})).mock,undefined);
  assert.equal(read("/graphql","application/json",JSON.stringify({query:"query Books { books { id } }"})).mock,undefined);
  assert.deepEqual(network.allowReads,[]);
  assert.deepEqual(network.allowGraphqlReads,[]);
  assert.ok(diagnostics.some(x=>x.code==="goal-mock"&&/catalog.ts:4/.test(x.message)));
  assert.ok(diagnostics.some(x=>x.code==="goal-mock"&&/books.ts:6/.test(x.message)));
});

test("untyped, conflicting, sensitive and write requests are not converted to reads",()=>{
  const unsafe = [
    rest.replace("/catalog","/api/session"),
    rest.replace("/catalog","/unsafe").replace("title:string","accessToken:string"),
    rest.replace("/catalog","/post").replace('"/post")','"/post",{method:"POST"})'),
    rest.replace("/catalog","/raw").replace("rows:Catalog","rows"),
    rest.replace("/catalog","/shared"),
    rest.replace("/catalog","/shared").replace("title:string","description:string"),
    graph.replace("query Books","mutation Books"),
    graph.replace("query Books", "query Books($id:ID!)"),
  ];
  const report = prepare({sources:unsafe.map((content,i)=>({path:"app"+i+".ts",content}))});
  assert.deepEqual(report.network.mocks,[]);
  assert.deepEqual(report.network.graphqlMocks,[]);
  assert.ok(report.diagnostics.some(x=>x.code==="goal-unverified"));
  assert.doesNotMatch(JSON.stringify(report.diagnostics),/accessToken|\/api\/session/);
});

test("uncertain transports, credentials, unsupported types and required real reads stay unresolved", () => {
  for (const content of [
    graph.replace('"Content-Type"', 'Authorization:"private", "Content-Type"'),
    graph.replace("query Books", "query Books($id:ID!)"),
    graph.replace("id name", "id subtitle"),
    graph.replace(".data as T", " as T"),
    graph.replace("query Books", "mutation Books"),
    rest.replace("const response","let response").replace("const rows", "response = other; const rows"),
    rest.replace("load()", "load(fetch)"),
    rest.replace("title:string", "title?:string"),
    rest.replace("title:string", "status:string"),
  ]) {
    const report = prepare({sources:[{path:"sample.ts",content}]});
    assert.equal(report.network.mocks.length+report.network.graphqlMocks.length,0,content);
    assert.ok(report.diagnostics.some(x=>x.code==="goal-unverified"));
    assert.doesNotMatch(JSON.stringify(report.diagnostics),/private/);
  }
  const network = networkSettingsSchema.parse({requiredReads:[{url:"/catalog"}]});
  assert.equal(prepare({network}).network.mocks.length,0);
});

test("capture dispatch marks generated data separately and blocks writes and unrelated requests", async () => {
  const { restrictCaptureRequests } = await import("../packages/core/dist/request-policy.js");
  const origin = new URL("http://localhost:4100");
  let handle;
  const context = {routeWebSocket(){},route(_pattern,fn){handle=fn;}};
  const policy = await restrictCaptureRequests(context,{},origin,process.cwd(),prepare().network);
  async function send(path,method,query) {
    const request = {url:()=>new URL(path,origin).href,resourceType:()=>"fetch",method:()=>method,
      headers:()=>({"content-type":"application/json"}),postData:()=>query ? JSON.stringify({query}) : null};
    let outcome;
    await handle({request:()=>request,fulfill:({status})=>{outcome=status;},abort:()=>{outcome="blocked";}});
    return outcome;
  }
  assert.equal(await send("/catalog","GET"),200);
  assert.equal(await send("/graphql","POST","query Books { books { id name } }"),200);
  assert.equal(await send("/catalog?different=1","GET"),"blocked");
  assert.equal(await send("/catalog","DELETE"),"blocked");
  assert.equal(await send("/graphql","POST","mutation Books { books { id name } }"),"blocked");
  assert.deepEqual(policy.snapshot().responses.map(r=>r.source),["generated-mock","generated-mock"]);
});
