import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { parseModels } from "../src/collab/catalog.mjs";
import { validateRoute } from "../src/collab/routing.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";

const fake=[{id:"test",efforts:["high"]}];
const complex={complexity:"complex",model:"test",effort:"high",reason:"Multi-module testing",prompt:"Test"};
const request={project:PROJECT,title:"Integration tests",requestId:"stable-key"};
const a=actor("a"), b=actor("b"), c=actor("c");
function setup(t,opts={}) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"collab-test-"));
  const rootDir=path.join(base,PROJECT),dataDir=path.join(base,"data");
  fs.mkdirSync(rootDir);
  const git=(...args)=>execFileSync("git",args,{cwd:rootDir,stdio:"ignore"});
  git("init","-q");
  git("-c","user.email=test@example.org","-c","user.name=Test","commit","-m","fixture","--allow-empty");
  const config={rootDir,dataDir};
  const board=new Board(config,{models:async()=>fake,run:async()=>"review this",...opts});
  t.after(()=>{board.close();fs.rmSync(base,{recursive:true,force:true,maxRetries:4});});
  return {board,config,base};
}
const claim=(board,who,t)=>board.update(who,{...t,action:"claim"});
test("catalog hides unavailable entries, simple does not allow model override",()=>{
  assert.deepEqual(parseModels([{id:"hidden",hidden:true},{id:"m",supportedReasoningEfforts:[{reasoningEffort:"low"}]}])[0].efforts,["low"]);
  assert.throws(()=>validateRoute({...complex,complexity:"simple"},fake));
  assert.throws(()=>validateRoute({...complex,effort:"ultra"},fake));
  assert.throws(()=>validateRoute({...complex,model:"no"},fake));
  assert.equal(validateRoute(complex,fake),"codex");
  assert.throws(()=>actor(null));
});
test("idempotent creation, single winner, handoff and isolated task paths",t=>{
  const {board}=setup(t);
  assert.throws(()=>board.create(a,{...request,project:"other"}));
  const task=board.create(a,request);
  assert.equal(board.create(a,request).id,task.id);
  const active=claim(board,b,task);
  assert.throws(()=>claim(board,a,task));
  assert.throws(()=>board.update(a,{...active,action:"complete",note:"bad"}));
  const handoff=board.update(b,{...active,action:"handoff",note:"Continue",target:c});
  assert.throws(()=>claim(board,a,handoff));
  assert.equal(claim(board,c,handoff).directory,active.directory);
  assert.notEqual(claim(board,a,board.create(a,{...request,requestId:"another"})).directory,active.directory);
  assert.equal(board.inspect(task.id).history.length,4);
});
test("direct work does not call CLI; concurrent delegation starts exactly once",async t=>{
  let runs=0,queries=0;
  const {board}=setup(t,{models:async()=>{queries++;return fake;},run:async()=>{runs++;return "ok";}});
  const active=claim(board,a,board.create(a,request));
  const simple=await board.route(a,{...active,complexity:"simple",reason:"small"});
  assert.equal(queries,0);
  const start=()=>board.route(a,{...simple,...complex});
  const results=await Promise.allSettled([start(),start()]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(runs,1);
  assert.equal(board.get(active.id).state,"review");
  assert.equal(board.get(active.id).result,"ok");
});
test("running job locks assignment; cancellation never reports success",async t=>{
  const {board}=setup(t,{run:(_,signal)=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error())))});
  const active=claim(board,a,board.create(a,request));
  const job=await board.route(a,{...active,...complex});
  assert.throws(()=>board.update(a,{...job,action:"handoff",note:"wait"}));
  assert.throws(()=>board.update(b,{...job,action:"cancel"}));
  board.update(a,{...job,action:"cancel"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(board.get(job.id).state,"stopped");
});
test("restart marks interrupted, does not replay",async t=>{
  const {board,config}=setup(t,{run:()=>new Promise(()=>{})});
  const active=claim(board,a,board.create(a,request));
  await board.route(a,{...active,...complex});
  board.close();
  const reopened=new Board(config);
  try { reopened.recoverStartup(); assert.equal(reopened.get(active.id).state,"interrupted"); } finally { reopened.close(); }
});
test("two OAuth clients share board across stateless HTTP calls",async t=>{
  const {base,board,config:repo}=setup(t);
  board.close();
  const {config,authStore}=fixture(repo.rootDir,base);
  const server=createHttpServer({config:{...config,rootDir:repo.rootDir,collaboration:true},authStore,audit:{log(){}}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port;
  try {
    const x=(await tokens(url)).access_token, y=(await tokens(url)).access_token;
    const list=await fetch(url+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",Authorization:"Bearer "+x},
      body:JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/list",params:{}})});
    const response=await list.json();
    assert.ok(response.result,JSON.stringify(response.error));
    const schema=response.result.tools.find(tool=>tool.name==="collab_create").inputSchema;
    for (const field of ["description","acceptanceCriteria","priority","dependencies","fileScope","execution","model","reasoningEffort"])
      assert.ok(schema.properties[field] && !schema.required.includes(field),field);
    async function call(token,name,args={}) {
      const res=await fetch(url+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",Authorization:"Bearer "+token},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
      const json=await res.json();
      assert.ok(json.result && !json.result.isError,JSON.stringify(json));
      return JSON.parse(json.result.content[0].text);
    }
    const task=await call(x,"collab_create",{...request,description:"Shared spec",priority:"high",
      acceptanceCriteria:["Pass"],fileScope:["src/**"],execution:"auto",model:"auto",reasoningEffort:"auto",dependencies:[]});
    assert.equal((await call(y,"collab_status",{id:task.id})).spec.description,"Shared spec");
    assert.equal((await call(y,"collab_board")).tasks[0].id,task.id);
    const active=await call(y,"collab_update",{id:task.id,rev:task.rev,action:"claim"});
    assert.equal(active.owner,(await call(y,"collab_board")).you);
    assert.notEqual(active.owner,(await call(x,"collab_board")).you);
    assert.deepEqual(active.spec.acceptanceCriteria,["Pass"]);
  } finally { await new Promise(resolve=>server.close(resolve)); authStore.close(); }
});
test("legacy SQLite rows and old requests retain defaults without migration",t=>{
  const {board}=setup(t);
  const task=board.create(a,request);
  board.db.prepare("UPDATE tasks SET body=json_remove(body,'$.spec') WHERE id=?").run(task.id);
  assert.equal(board.inspect(task.id).spec.execution,"auto");
  assert.equal(board.list(a).tasks[0].priority,"normal");
  assert.equal(board.create(a,request).id,task.id);
  assert.throws(()=>board.create(a,{...request,description:"changed"}),/different task/);
  assert.equal(claim(board,b,task).spec.model,"auto");
});
test("priority, scope validation, dependency readiness and retries",t=>{
  const {board}=setup(t);
  for(const options of [{fileScope:["../private"]},{fileScope:["C:/private"]},
    {execution:"mcp",model:"test"},{priority:"nonsense"},{dependencies:[crypto.randomUUID()]}])
    assert.throws(()=>board.create(a,{...request,...options}));
  const base=board.create(a,request);
  const spec={...request,requestId:"child",priority:"urgent",fileScope:["src/**"],dependencies:[base.id]};
  const task=board.create(a,spec);
  assert.equal(board.create(a,{...spec,dependencies:[base.id,base.id]}).id,task.id);
  assert.equal(board.list(b).tasks[0].id,task.id);
  assert.deepEqual(board.inspect(task.id).blockedBy,[base.id]);
  assert.throws(()=>claim(board,b,task),/Unfinished/);
  assert.equal(board.get(task.id).directory,undefined);
  board.update(a,{...claim(board,a,base),action:"complete",note:"tested"});
  assert.deepEqual(board.inspect(task.id).blockedBy,[]);
  assert.deepEqual(claim(board,b,task).spec.fileScope,["src/**"]);
});
test("handoff retains pinned settings and forwards requirements to runner",async t=>{
  let launched;
  const {board}=setup(t,{run:async task=>{launched=task;return "ok";}});
  const task=board.create(a,{...request,description:"Build queue",fileScope:["src/jobs/**"],
    acceptanceCriteria:["Preserve order"],execution:"codex",model:"test",reasoningEffort:"high"});
  const next=board.update(a,{...claim(board,a,task),action:"handoff",note:"please review"});
  const {id,rev}=claim(board,b,next);
  const args={id,rev,complexity:"complex",reason:"review",prompt:"Proceed"};
  await assert.rejects(board.route(b,{...args,model:"different"}),/Conflicting/);
  await assert.rejects(board.route(b,{...args,effort:"low"}),/Conflicting/);
  await assert.rejects(board.route(b,{...args,complexity:"simple"}),/complex task/);
  const job=await board.route(b,args);
  assert.equal(job.model,"test");
  assert.equal(job.effort,"high");
  await new Promise(resolve=>setImmediate(resolve));
  for (const text of ["Build queue","Preserve order","src/jobs/**","Proceed"])
    assert.ok(launched.prompt.includes(text));
});
test("MCP-only complex work skips model discovery and never launches CLI",async t=>{
  let calls=0;
  const {board}=setup(t,{models:async()=>{calls++;return fake;},run:async()=>{calls++;}});
  const {id,rev}=claim(board,a,board.create(a,{...request,execution:"mcp"}));
  await assert.rejects(board.route(a,{id,rev,...complex}),/MCP-only/);
  assert.equal((await board.route(a,{id,rev,complexity:"complex",reason:"owner restriction"})).route,"mcp");
  assert.equal(calls,0);
});
