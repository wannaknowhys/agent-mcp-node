import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listModels } from "./catalog.mjs";
import { validateRoute } from "./routing.mjs";
import { runCodex } from "./runner.mjs";
import { makeSpec, routeOptions, assignment } from "./spec.mjs";

export const PROJECT = "agent-mcp-node";
const git = (cwd,...args) => execFileSync("git",args,{
  cwd,timeout:15000, windowsHide:true, encoding:"utf8",stdio:["ignore","pipe","pipe"]
}).trim();

export function actor(clientId) {
  if (!clientId || clientId === "unknown") throw Error("OAuth client required");
  return createHash("sha256").update(clientId).digest("hex").slice(0,24);
}
export class Board {
  constructor({rootDir,dataDir}, {models=listModels,run=runCodex,timeout=1800000}={}) {
    this.root = fs.realpathSync(rootDir);
    this.home = path.join(dataDir,"collaboration");
    this.models = models;
    this.run = run;
    this.timeout = timeout;
    this.jobs = new Map();
    fs.mkdirSync(this.home,{recursive:true});
    this.db = new DatabaseSync(path.join(this.home,"board.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, request TEXT UNIQUE, rev INTEGER, body TEXT);
      CREATE TABLE IF NOT EXISTS events(task TEXT, rev INTEGER, who TEXT, action TEXT, note TEXT, at TEXT,
        PRIMARY KEY(task,rev));`);
    // A single production HTTP server owns this board. Never replay work on restart.
    for (const {body} of this.db.prepare("SELECT body FROM tasks WHERE json_extract(body,'$.state')='running'").all())
      this.save(JSON.parse(body),"system","interrupted",{state:"interrupted"},"Check for leftover processes and inspect changes before retry.");
  }
  get(id) {
    const row = this.db.prepare("SELECT body FROM tasks WHERE id=?").get(id);
    if (!row) throw Error("Task not found");
    const task=JSON.parse(row.body);
    task.spec ??= makeSpec({});
    return task;
  }
  save(task,who,action,changes,note="") {
    const next = {...task,...changes,rev:task.rev+1,updated:new Date().toISOString()};
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!task.rev) this.db.prepare("INSERT INTO tasks VALUES(?,?,?,?)")
        .run(task.id,task.request,next.rev,JSON.stringify(next));
      else if (!this.db.prepare("UPDATE tasks SET rev=?,body=? WHERE id=? AND rev=?")
        .run(next.rev,JSON.stringify(next),task.id,task.rev).changes)
          throw Error("Task changed. Read current revision.");
      this.db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?)")
        .run(task.id,next.rev,who,action,note,next.updated);
      this.db.exec("COMMIT");
      return next;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  create(who,{title,requestId,project,...options}) {
    if (project!==PROJECT) throw Error("Ask the owner before adding another project");
    const spec=makeSpec(options);
    const request = who + ":" + requestId;
    const old = this.db.prepare("SELECT body FROM tasks WHERE request=?").get(request);
    if (old) {
      const t=JSON.parse(old.body);
      t.spec ??= makeSpec({});
      if (title!==t.title || JSON.stringify(spec)!==JSON.stringify(t.spec))
        throw Error("requestId already used for different task requirements");
      return t;
    }
    // Dependencies are immutable references to earlier tasks, so cycles cannot form.
    for (const dependency of spec.dependencies) {
      const row=this.db.prepare("SELECT body FROM tasks WHERE id=?").get(dependency);
      if (!row || JSON.parse(row.body).project!==project) throw Error("Unknown dependency: "+dependency);
      if (JSON.parse(row.body).state==="cancelled") throw Error("Cancelled dependency: "+dependency);
    }
    const id=randomUUID();
    return this.save({id,request,title,project,spec,rev:0,owner:null,state:"open"},who,"create",{});
  }
  blockedBy(spec) {
    const state=this.db.prepare("SELECT json_extract(body,'$.state') AS state FROM tasks WHERE id=?");
    return spec.dependencies.filter(id=>state.get(id)?.state!=="done");
  }
  inspect(id) {
    const task=this.get(id);
    return {...task,blockedBy:this.blockedBy(task.spec),history:this.db.prepare("SELECT * FROM events WHERE task=? ORDER BY rev DESC LIMIT 20").all(id)};
  }
  list(who,offset=0) {
    const rows=this.db.prepare(`SELECT body FROM tasks ORDER BY
      CASE json_extract(body,'$.spec.priority') WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'low' THEN 3 ELSE 2 END,
      json_extract(body,'$.updated') DESC,id LIMIT 25 OFFSET ?`).all(offset);
    return {you:who, tasks:rows.map(({body})=>{
      const {id,rev,title,owner,state,updated,target,spec=makeSpec({})}=JSON.parse(body);
      return {id,rev,title,owner,state,updated,target,priority:spec.priority,execution:spec.execution,
        blockedBy:this.blockedBy(spec),fileScope:spec.fileScope.slice(0,5),fileCount:spec.fileScope.length};
    })};
  }
  checkout(t) {
    if (t.directory) {
      if (fs.realpathSync(t.directory)!==t.directory || git(t.directory,"branch","--show-current")!==t.branch ||
          fs.realpathSync(git(t.directory,"rev-parse","--path-format=absolute","--git-common-dir"))!==
          fs.realpathSync(git(this.root,"rev-parse","--path-format=absolute","--git-common-dir")))
        throw Error("Worktree changed. Inspect manually.");
      return {directory:t.directory};
    }
    const base=git(this.root,"rev-parse","--verify","HEAD");
    const branch="collab/"+t.id;
    const parent=path.join(path.dirname(this.root),".agent-mcp-tasks");
    fs.mkdirSync(parent,{recursive:true});
    if (fs.realpathSync(parent)!==parent) throw Error("Unexpected worktree parent");
    const directory=path.join(parent,t.id);
    git(this.root,"worktree","add","-b",branch,directory,base);
    return {directory:fs.realpathSync(directory),branch,base};
  }
  update(who,{id,rev,action,note="",target=null}) {
    const t=this.get(id);
    if (t.rev!==rev) throw Error("Stale revision. Read the task again.");
    if (action==="claim") {
      if (t.state!=="open" || (t.target && t.target!==who)) throw Error("Task unavailable");
      const blocked=this.blockedBy(t.spec);
      if (blocked.length) throw Error("Unfinished dependencies: "+blocked.join(", "));
      return this.save(t,who,action,{...this.checkout(t),state:"claimed",owner:who,target:null});
    }
    if (t.owner!==who) throw Error("Only the current assignee can change this task");
    if (action==="cancel" && t.state==="running") {
      this.jobs.get(id)?.abort();
      return {id,state:"stopping"};
    }
    if (t.state==="running" || t.state==="done" || t.state==="cancelled") throw Error("Task is locked");
    if (!note.trim()) throw Error("Provide a progress or handoff note");
    if (action==="handoff") return this.save(t,who,action,{state:"open",owner:null,target},note);
    if (action==="progress") return this.save(t,who,action,{},note);
    if (action==="complete") return this.save(t,who,action,{state:"done"},note);
    if (action==="cancel") return this.save(t,who,action,{state:"cancelled"},note);
    throw Error("Invalid task transition");
  }
  async route(who,args) {
    const {id,rev,reason,prompt,complexity}=args;
    const check=()=>{
      const t=this.get(id);
      if (t.owner!==who || t.rev!==rev || !["claimed","review","failed","interrupted","stopped"].includes(t.state))
        throw Error("Claim the task first or refresh its revision");
      return t;
    };
    const {direct,model,effort}=routeOptions(check().spec,args);
    if (direct && prompt !== undefined) throw Error("Direct MCP uses no Codex prompt");
    const route=direct
      ? validateRoute({...args,complexity:"simple"})
      : validateRoute({...args,model,effort},await this.models());
    const t=check();
    this.checkout(t);
    if (route==="mcp") return this.save(t,who,"direct",{state:"claimed",route,model:null,effort:null},reason);
    if (!prompt?.trim()) throw Error("Explicit Codex assignment required");
    if (this.jobs.size>=3) throw Error("Three Codex jobs already active");
    const controller=new AbortController();
    const next=this.save(t,who,"delegate",{state:"running",route,model,effort,result:null},reason);
    this.jobs.set(id,controller);
    const timer=setTimeout(()=>controller.abort(),this.timeout);
    controller.signal.addEventListener("abort",()=>clearTimeout(timer),{once:true});
    const finish=(state,result)=>{
      clearTimeout(timer);
      this.jobs.delete(id);
      if (!this.closed) this.save(next,who,state,{state,result});
    };
    Promise.resolve().then(()=>{
      controller.signal.throwIfAborted();
      return this.run({...next,prompt:assignment(t.spec,prompt)},controller.signal);
    })
      .then(result=>controller.signal.aborted ? finish("stopped",null) : finish("review",result),
        ()=>finish(controller.signal.aborted?"stopped":"failed","Inspect worktree. Check sandbox, login, quota and model. No automatic retry."))
      .catch(()=>console.error("Collaboration board failed to persist task outcome",id));
    return next;
  }
  close() {
    if (this.closed) return;
    this.closed=true;
    for (const job of this.jobs.values()) job.abort();
    this.db.close();
  }
}
