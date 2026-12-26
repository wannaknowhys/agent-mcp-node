import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { sessionIdentity } from "../src/collab/lease.mjs";

const fake=[{id:"test",efforts:["high"]}];
const complex={complexity:"complex",model:"test",effort:"high",reason:"Multi-module testing",prompt:"Test"};
const request={project:PROJECT,title:"Integration tests",requestId:"stable-key"};
const a=actor("a"), b=actor("b"), c=actor("c");
const sessB=sessionIdentity("b","family-b"), sessC=sessionIdentity("c","family-c");
async function approveTakeover(board,who,task,session){
  const challenge=await board.takeover(who,task,session);
  assert.equal(challenge.approvalRequired,true);
  fs.mkdirSync(path.dirname(challenge.approvalFile),{recursive:true});
  fs.writeFileSync(challenge.approvalFile,JSON.stringify(challenge.approvalTemplate));
}
function setup(t,opts={}) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"collab-test-"));
  const rootDir=path.join(base,PROJECT),dataDir=path.join(base,"data");
  fs.mkdirSync(rootDir);
  const git=(...args)=>execFileSync("git",args,{cwd:rootDir,stdio:"ignore"});
  git("init","-q");
  git("-c","user.email=test@example.org","-c","user.name=Test","commit","-m","fixture","--allow-empty");
  const config={rootDir,dataDir};
  const board=new Board(config,{models:async()=>fake,run:async()=>"review this",...opts});
  const copies=[];
  t.after(()=>{for (const copy of copies) copy.close();board.close();fs.rmSync(base,{recursive:true,force:true,maxRetries:4});});
  return {board,config,copies};
}
const claim=(board,who,t)=>board.update(who,{...t,action:"claim"});
const stopped=()=>({executorStopped:true,processTreeStopped:true});
function leased(t,options={}) {
  let now=1000;
  const opts={clock:()=>now,leaseMs:100,...options};
  const {board,config,copies}=setup(t,opts);
  const task=claim(board,a,board.create(a,request));
  function restart() {
    board.close();
    const copy=new Board(config,opts);
    copy.recoverStartup();
    copies.push(copy);
    return copy;
  }
  return {board,task,restart,time:n=>{now=n;}};
}

test("owner-only renewal survives restart, expires exactly at deadline",async t=>{
  const {board,task,restart,time}=leased(t);
  assert.throws(()=>board.heartbeat("unknown",task),/OAuth/);
  assert.throws(()=>board.heartbeat(a,{id:task.id,rev:"2"}),/Invalid/);
  assert.throws(()=>board.heartbeat(b,task),/assignee/);
  time(1080);
  const h=board.heartbeat(a,task);
  assert.equal(h.lease.generation,task.lease.generation);
  assert.equal(h.lease.expiresAt,1180);
  assert.throws(()=>board.heartbeat(a,task),/Stale/);
  const next=restart();
  assert.deepEqual(next.get(h.id).lease,h.lease);
  time(1179);
  assert.equal(next.list(a).tasks[0].leaseState,"active");
  time(1180);
  assert.equal(next.inspect(h.id).leaseState,"expired");
  assert.throws(()=>next.heartbeat(a,h),/inactive/);
  assert.throws(()=>next.update(a,{...h,action:"handoff",note:"x"}),/inactive/);
  await assert.rejects(next.route(a,{...h,...complex}),/inactive/);
  await assert.rejects(next.takeover(b,{...h,...stopped()}),/distinguishable OAuth/);
});

test("both stop checks mandatory, one concurrent winner, dirty worktree preserved",async t=>{
  let proof={executorStopped:true};
  const {board,task,time}=leased(t,{verifyStopped:async()=>proof});
  await assert.rejects(board.takeover(b,task),/eligible/);
  const dirty=path.join(task.directory,"untouched.txt");
  fs.writeFileSync(dirty,"unfinished");
  time(1100);
  await approveTakeover(board,b,task,sessB);
  await assert.rejects(board.takeover(b,task,sessB),/not verified/);
  proof={processTreeStopped:true};
  // Failed verification must leave the original approval usable.
  await assert.rejects(board.takeover(b,task,sessB),/not verified/);
  proof=stopped();
  const results=await Promise.allSettled([board.takeover(b,task,sessB),board.takeover(c,task,sessC)]);
  const winners=results.filter(x=>x.status==="fulfilled"&&x.value.owner);
  assert.equal(winners.length,1);
  const {value:h}=winners[0];
  assert.equal(h.directory,task.directory);
  assert.notEqual(h.lease.generation,task.lease.generation);
  assert.equal(fs.readFileSync(dirty,"utf8"),"unfinished");
  assert.throws(()=>board.heartbeat(a,h),/assignee/);
  assert.throws(()=>board.update(a,{...h,action:"complete",note:"x"}),/assignee/);
  assert.equal(board.update(h.owner,{...h,action:"complete",note:"done"},h.lease.session).lease,null);
});

test("running heartbeat does not discard the runner result; live job blocks takeover",async t=>{
  let finish;
  const {board,task,time}=leased(t,{verifyStopped:stopped,run:()=>new Promise(r=>{finish=r;})});
  const job=await board.route(a,{...task,...complex});
  time(1050);
  const renewed=board.heartbeat(a,job);
  time(1200);
  await assert.rejects(board.takeover(b,renewed),/eligible/);
  finish("ok");
  await new Promise(resolve=>setImmediate(resolve));
  const end=board.get(task.id);
  assert.equal(end.result,"ok");
  assert.equal(end.state,"review");
  assert.equal(end.rev,renewed.rev+1);
});

test("interrupted runner cannot be replayed or handed off after restart",async t=>{
  const {board,task,time,restart}=leased(t,{run:()=>new Promise(()=>{}),verifyStopped:stopped});
  await board.route(a,{...task,...complex});
  const next=restart();
  const interrupted=next.get(task.id);
  assert.throws(()=>next.update(a,{...interrupted,action:"handoff",note:"x"}),/Interrupted/);
  await assert.rejects(next.route(a,{...interrupted,...complex}),/Interrupted/);
  time(1100);
  assert.equal((await next.takeover(b,interrupted)).owner,b);
});

test("pre-lease claims migrate once, handoff invalidates previous generation",t=>{
  const {board,task,restart}=leased(t);
  board.save(task,a,"fixture",{lease:undefined});
  const next=restart();
  const migrated=next.get(task.id);
  assert.equal(migrated.lease.expiresAt,1100);
  const open=next.update(a,{...migrated,action:"handoff",note:"ready"});
  assert.equal(open.lease,null);
  const claimed=claim(next,b,open);
  assert.notEqual(claimed.lease.generation,migrated.lease.generation);
  assert.throws(()=>claim(next,c,open),/Stale/);
});

test("expiry between validation and write rolls back; model lookup cannot race expiry",async t=>{
  const {board,task}=leased(t);
  let reads=0;
  board.clock=()=>++reads===1 ? 1099 : 1100;
  assert.throws(()=>board.heartbeat(a,task),/inactive/);
  assert.equal(board.get(task.id).rev,task.rev);
  reads=0;
  await assert.rejects(board.route(a,{...task,...complex}),/inactive/);
  assert.equal(board.jobs.size,0);
  assert.equal(board.get(task.id).rev,task.rev);
});


test("silent locally spawned runner renews independently; exit stops renewal",async t=>{
  let hooks,finish; const {board,task,time}=leased(t,{periodicCheckpointMs:0,run:(_payload,_signal,h)=>{
    hooks=h; h.onSpawn({pid:55111}); return new Promise(r=>{finish=r;});
  }});
  const job=await board.route(a,{...task,...complex});
  await new Promise(r=>setTimeout(r,5));
  time(1075); await new Promise(r=>setTimeout(r,45));
  const first=board.get(job.id); assert.equal(first.lease.expiresAt,1175);
  time(1150); await new Promise(r=>setTimeout(r,45));
  const second=board.get(job.id); assert.equal(second.lease.expiresAt,1250);
  hooks.onExit({pid:55111,code:0});
  time(1251); await new Promise(r=>setTimeout(r,45));
  assert.equal(board.get(job.id).lease.expiresAt,1250);
  finish("ok"); await new Promise(r=>setTimeout(r,10));
  assert.equal(board.get(job.id).state,"review");
});
