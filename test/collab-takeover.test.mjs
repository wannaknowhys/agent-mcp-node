import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { WorktreeWriteGuard } from "../src/collab/lease-guard.mjs";
import { sessionIdentity } from "../src/collab/lease.mjs";

const A1 = { mode:"oauth", clientId:"takeover-client-a", family:"family-a1" };
const A2 = { mode:"oauth", clientId:"takeover-client-a", family:"family-a2" };
const B = { mode:"oauth", clientId:"takeover-client-b", family:"family-b1" };
const C = { mode:"oauth", clientId:"takeover-client-c", family:"family-c1" };
const whoA = actor(A1.clientId), whoB = actor(B.clientId);
const sess = auth => sessionIdentity(auth.clientId, auth.family);

function setup(t, clock) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-takeover-"));
  const rootDir = path.join(base, PROJECT), dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir, { recursive:true });
  const git = (...a) => execFileSync("git", a, { cwd:rootDir, stdio:"ignore" });
  git("init","-q"); git("-c","user.email=test@example.org","-c","user.name=Test","commit","-m","fixture","--allow-empty");
  const boards=[];
  const create=()=>{
    const board=new Board({rootDir,dataDir},{models:async()=>[],run:async()=>"ok",clock,leaseMs:100});
    const integration=attachIntegration(board,{processInspector:{snapshot:()=>({verifiable:true,processes:[]})},
      getCliStatus:async()=>"available",getAccountKey:async()=>"acct",getUsage:async()=>null});
    boards.push(board); return {board,integration};
  };
  const first=create();
  t.after(()=>{ for(const b of boards) try{b.close()}catch{} fs.rmSync(base,{recursive:true,force:true,maxRetries:4}); });
  return {...first,create};
}
function claim(board, auth, requestId) {
  const task=board.create(actor(auth.clientId),{project:PROJECT,title:requestId,requestId});
  return board.update(actor(auth.clientId),{id:task.id,rev:task.rev,action:"claim"},sess(auth));
}
function approve(challenge, mutate=x=>x) {
  fs.mkdirSync(path.dirname(challenge.approvalFile),{recursive:true});
  fs.writeFileSync(challenge.approvalFile,JSON.stringify(mutate({...challenge.approvalTemplate})));
}

test("same OAuth client sessions are isolated; normal handoff still works", async t => {
  let now=10_000; const {board,integration}=setup(t,()=>now);
  const claimed=claim(board,A1,"session-isolation");
  assert.equal(claimed.lease.session,sess(A1));
  assert.throws(()=>integration.heartbeat(A2,{id:claimed.id,rev:claimed.rev}),/session mismatch/);
  assert.throws(()=>board.update(whoA,{id:claimed.id,rev:claimed.rev,action:"progress",note:"x"},sess(A2)),/session mismatch/);
  assert.throws(()=>integration.checkpoint(A2,{id:claimed.id,rev:claimed.rev,summary:"x"}),/session mismatch/);
  const guard=new WorktreeWriteGuard(board,actor,{processInspector:{snapshot:()=>({verifiable:true,processes:[]})}});
  assert.throws(()=>guard.assertWriteAllowed(path.join(claimed.directory,"x.txt"),{tool:"write",auth:A2}),/different OAuth session/);
  assert.throws(()=>guard.assertShellAllowed({command:"echo hi",workdir:claimed.directory,auth:A2}),/different OAuth session/);
  guard.assertWriteAllowed(path.join(claimed.directory,"x.txt"),{tool:"write",auth:A1});
  const hb=integration.heartbeat(A1,{id:claimed.id,rev:claimed.rev});
  const handed=board.update(whoA,{id:claimed.id,rev:hb.rev,action:"handoff",note:"to B",target:whoB},sess(A1));
  const bClaim=board.update(whoB,{id:claimed.id,rev:handed.rev,action:"claim"},sess(B));
  assert.equal(bClaim.lease.session,sess(B));
});

test("cross-client takeover requires bound owner approval and isolates old session", async t => {
  let now=20_000; const {board,integration}=setup(t,()=>now);
  const claimed=claim(board,A1,"cross-client");
  fs.writeFileSync(path.join(claimed.directory,"dirty.txt"),"keep");
  now+=200;
  const challenge=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  assert.equal(challenge.approvalRequired,true);
  assert.equal(board.get(claimed.id).owner,whoA);
  approve(challenge,x=>({...x,targetActor:actor(C.clientId)}));
  const wrong=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  assert.equal(wrong.approvalRequired,true);
  approve(wrong,x=>({...x,rev:x.rev+1}));
  const stale=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  assert.equal(stale.approvalRequired,true);
  approve(stale);
  const taken=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  assert.equal(taken.owner,whoB); assert.equal(taken.lease.session,sess(B));
  assert.equal(fs.readFileSync(path.join(claimed.directory,"dirty.txt"),"utf8"),"keep");
  assert.equal(fs.existsSync(stale.approvalFile),false);
  assert.throws(()=>integration.heartbeat(A1,{id:claimed.id,rev:taken.rev}),/assignee/);
  assert.throws(()=>board.update(whoA,{id:claimed.id,rev:taken.rev,action:"progress",note:"old"},sess(A1)),/assignee/);
  const guard=new WorktreeWriteGuard(board,actor,{processInspector:{snapshot:()=>({verifiable:true,processes:[]})}});
  assert.throws(()=>guard.assertWriteAllowed(path.join(claimed.directory,"x.txt"),{tool:"write",auth:A1}),/not the current owner/);
});

test("same-session reconnect needs no approval; new session does", async t => {
  let now=30_000; const {board,integration}=setup(t,()=>now);
  const claimed=claim(board,A1,"reconnect");
  now+=200;
  const challenge=await integration.takeover(A2,{id:claimed.id,rev:claimed.rev});
  assert.equal(challenge.approvalRequired,true);
  const reconnected=await integration.takeover(A1,{id:claimed.id,rev:claimed.rev});
  assert.equal(reconnected.owner,whoA); assert.equal(reconnected.lease.session,sess(A1));
  assert.notEqual(reconnected.lease.generation,claimed.lease.generation);
});

test("in-flight operation blocks approved takeover without consuming approval", async t => {
  let now=40_000; const {board,integration}=setup(t,()=>now);
  const claimed=claim(board,A1,"inflight");
  const op=board.inflightStore.begin({taskId:claimed.id,owner:whoA,generation:claimed.lease.generation,kind:"upload",target:claimed.directory});
  now+=200;
  await assert.rejects(integration.takeover(B,{id:claimed.id,rev:claimed.rev}),/in-flight/);
  board.inflightStore.finish(op.id,"finished","test");
  const challenge=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  approve(challenge);
  const op2=board.inflightStore.begin({taskId:claimed.id,owner:whoA,generation:claimed.lease.generation,kind:"shell",target:claimed.directory});
  await assert.rejects(integration.takeover(B,{id:claimed.id,rev:claimed.rev}),/in-flight/);
  assert.equal(fs.existsSync(challenge.approvalFile),true);
  board.inflightStore.finish(op2.id,"finished","test");
  assert.equal((await integration.takeover(B,{id:claimed.id,rev:claimed.rev})).owner,whoB);
});

test("concurrent approved takeover has one winner; approval survives restart", async t => {
  let now=50_000; const ctx=setup(t,()=>now); let {board,integration}=ctx;
  const claimed=claim(board,A1,"race-restart");
  fs.writeFileSync(path.join(claimed.directory,"dirty.txt"),"keep");
  now+=200;
  const challenge=await integration.takeover(B,{id:claimed.id,rev:claimed.rev});
  approve(challenge);
  board.close();
  ({board,integration}=ctx.create());
  const results=await Promise.allSettled([
    integration.takeover(B,{id:claimed.id,rev:claimed.rev}),
    integration.takeover(B,{id:claimed.id,rev:claimed.rev}),
  ]);
  assert.equal(results.filter(r=>r.status==="fulfilled"&&r.value.owner===whoB).length,1);
  assert.equal(board.get(claimed.id).lease.session,sess(B));
  assert.equal(fs.readFileSync(path.join(claimed.directory,"dirty.txt"),"utf8"),"keep");
});
