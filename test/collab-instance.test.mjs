import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { createHttpServer } from "../src/http/server.mjs";

const owner = actor("instance-test");
const configFor = (config) => ({ ...config, work_dir: config.rootDir,
  public_url: "https://instance.example.test", collaboration: true,
  host: "127.0.0.1" });
const makeServer = (config) => createHttpServer({ config: configFor(config),
  authStore: { issuer: "https://instance.example.test" }, audit: { log() {} } });
const listen = async (server, port = 0) => {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const close = async (server) => {
  const closed = once(server, "close");
  server.close();
  await closed;
};
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-instance-"));
  const rootDir = path.join(base, PROJECT), dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir);
  execFileSync("git", ["init", "-q"], { cwd: rootDir });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-m", "fixture"], { cwd: rootDir });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return { rootDir, dataDir };
}
function snapshot(config, id) {
  const db = new DatabaseSync(path.join(config.dataDir, "collaboration", "board.sqlite"), { readOnly: true });
  try {
    return {
      task: JSON.parse(db.prepare("SELECT body FROM tasks WHERE id=?").get(id).body),
      events: db.prepare("SELECT rev, action, note FROM events WHERE task=? ORDER BY rev").all(id),
      queue: db.prepare("SELECT * FROM fallback_queue WHERE task=?").get(id),
      execution: db.prepare("SELECT * FROM lease_executions WHERE task=?").get(id),
      checkpoints: db.prepare("SELECT seq, trigger FROM checkpoints WHERE task=? ORDER BY seq").all(id),
    };
  } finally { db.close(); }
}
const contender = String.raw`
import { createHttpServer } from "./src/http/server.mjs";
const config = JSON.parse(process.argv[1]);
let server;
try {
  server = createHttpServer({config, authStore:{issuer:config.public_url}, audit:{log(){}}});
  server.once("error", e => { console.log(e.code ?? e.message); process.exitCode=2; });
  server.listen(Number(process.argv[2]), "127.0.0.1", () => {
    console.log("ready");
    server.close();
  });
} catch(e) { console.log(e.code ?? e.message); process.exitCode=2; }
`;
function compete(config, port) {
  try {
    return { code: 0, text: execFileSync(process.execPath,
      ["--input-type=module", "-e", contender, JSON.stringify(configFor(config)), String(port)],
      { encoding: "utf8", timeout: 15000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim() };
  } catch (e) { return { code: e.status, text: e.stdout?.trim() }; }
}
const primary = String.raw`
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Board, PROJECT, actor } from "./src/collab/board.mjs";
import { attachIntegration } from "./src/collab/integration.mjs";
const config = JSON.parse(process.argv[1]);
const who = actor("instance-test");
let finish;
const board = new Board(config, { models: async()=>[{id:"test",efforts:["high"]}],
  run: () => new Promise(resolve=>finish=resolve) });
attachIntegration(board);
const server = http.createServer();
server.listen(0,"127.0.0.1", async () => {
  board.recoverStartup();
  const task=board.create(who,{project:PROJECT,title:"active",requestId:"primary"});
  const claimed=board.update(who,{...task, action:"claim"});
  fs.writeFileSync(path.join(claimed.directory,"wip.txt"),"preserve");
  const job=await board.route(who,{...claimed,complexity:"complex",model:"test",effort:"high",reason:"test",prompt:"test"});
  board.db.prepare("INSERT INTO fallback_queue VALUES(?,?,?,?,?)").run(job.id,who,"running",null,JSON.stringify({owner:who,state:"running"}));
  process.send({id:job.id,port:server.address().port});
  process.on("message", async msg=>{
    if(msg==="finish"){
      finish("result preserved");
      await new Promise(r=>setImmediate(r));
      process.send(board.get(job.id));
    }
    if(msg==="close"){server.close(()=>{board.close();process.disconnect();});}
  });
});
`;
async function startPrimary(t, config) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", primary, JSON.stringify(config)],
    { stdio: ["ignore","ignore","inherit","ipc"], windowsHide: true });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill(); await exited;
    }
  });
  const [info] = await once(child, "message");
  return { child, ...info };
}
test("independent competing HTTP instances cannot change a running task or its queue", { timeout: 30000 }, async t => {
  const config = setup(t);
  const {child,id,port} = await startPrimary(t, config);
  const before = snapshot(config,id);
  assert.equal(before.task.state,"running");
  assert.equal(before.queue.state,"running");
  assert.deepEqual(compete(config,port),{code:2,text:"ECOLLABLOCK"});
  assert.deepEqual(compete(config,0),{code:2,text:"ECOLLABLOCK"});
  assert.deepEqual(compete({...config,dataDir:path.join(config.dataDir,"..","data")},0),
    {code:2,text:"ECOLLABLOCK"});
  assert.deepEqual(compete({...config,dataDir:path.join(config.dataDir,"different")},0),
    {code:0,text:"ready"});
  assert.deepEqual(snapshot(config,id),before);
  const result = once(child,"message");
  child.send("finish");
  const [done] = await result;
  assert.equal(done.state,"review");
  assert.equal(done.result,"result preserved");
  assert.equal(done.rev,before.task.rev+1);
  const exited = once(child,"exit"); child.send("close"); await exited;
  assert.equal(compete(config,0).code,0);
});

test("crash recovery occurs only after successful listen and never repeats interruption", { timeout: 30000 }, async t => {
  const config = setup(t);
  const {child,id} = await startPrimary(t,config);
  const before = snapshot(config,id);
  const exited = once(child,"exit");
  child.kill("SIGKILL");
  await exited;
  const preliminary = new Board(config);
  assert.deepEqual(snapshot(config,id),before);
  preliminary.close();

  const blocker = http.createServer();
  const occupiedPort = await listen(blocker);
  try {
    const rejected = makeServer(config);
    await assert.rejects(listen(rejected,occupiedPort),{ code:"EADDRINUSE" });
    assert.deepEqual(snapshot(config,id),before);
  } finally { await close(blocker); }

  const server = makeServer(config);
  try {
    assert.equal(server.collaborationReady,false);
    assert.deepEqual(snapshot(config,id),before);
    const port = await listen(server);
    assert.equal(server.collaborationReady,true);
    assert.equal((await fetch("http://127.0.0.1:"+port+"/healthz")).status,200);
    const after = snapshot(config,id);
    assert.equal(after.task.state,"interrupted");
    assert.equal(after.task.rev,before.task.rev+1);
    assert.deepEqual(after.task.lease,before.task.lease);
    assert.deepEqual(after.execution,before.execution);
    assert.deepEqual(after.queue,before.queue);
    assert.match(after.events.at(-1).note,/stop not verified/);
    assert.equal(after.events.filter(e=>e.action==="interrupted").length,1);
    assert.deepEqual(after.checkpoints.slice(0,before.checkpoints.length),before.checkpoints);
    assert.equal(after.checkpoints.length,before.checkpoints.length+1);
    assert.equal(after.checkpoints.at(-1).trigger,"interrupt");
    assert.equal(fs.readFileSync(path.join(after.task.directory,"wip.txt"),"utf8"),"preserve");
  } finally { await close(server); }

  const afterFirst = snapshot(config,id);
  const again = makeServer(config);
  try { await listen(again); assert.deepEqual(snapshot(config,id),afterFirst); }
  finally { await close(again); }
  // Unknown process identity cannot be treated as evidence of termination.
  const board = new Board(config);
  try {
    attachIntegration(board);
    board.clock = () => before.task.lease.expiresAt+1;
    await assert.rejects(board.takeover(owner,{id,rev:afterFirst.task.rev}),/Stop not verified/);
  } finally { board.close(); }
});

test("constructor failure releases directory lock and never recovers tasks", t => {
  const config = setup(t);
  const home = path.join(config.dataDir,"collaboration");
  fs.mkdirSync(path.join(home,"board.sqlite"),{recursive:true});
  assert.throws(()=>new Board(config), error=>error.code!=="ECOLLABLOCK");
  fs.rmdirSync(path.join(home,"board.sqlite"));
  const board = new Board(config);
  board.close();
  // HTTP construction after locking can fail on its staging directory too.
  const staging = path.join(config.dataDir,"transfer-staging");
  fs.writeFileSync(staging,"not a directory");
  assert.throws(()=>makeServer(config), error=>error.code!=="ECOLLABLOCK");
  fs.unlinkSync(staging);
  const reopened = new Board(config);
  reopened.close();
});
