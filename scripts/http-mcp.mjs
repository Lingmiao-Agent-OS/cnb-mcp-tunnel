import { spawn } from 'node:child_process';
import { createSessionStore,DEFAULT_SESSION_LIMITS,DEFAULT_SESSION_RECOVERY } from './http-session-store.mjs';
import { messages } from './cnb-mcp-proxy.mjs';

const VERSIONS = new Set(['2025-03-26', '2025-06-18', '2025-11-25']);
const DEFAULT_VERSION = '2025-03-26';
// The image's pinned CNB CLI has an established legacy STDIO baseline.
const UPSTREAM_VERSION = '2024-11-05';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rpcError = (id, code, message) => ({ jsonrpc:'2.0', id, error:{ code, message } });
const problem = (status, message) => Object.assign(new Error(message), { status });
const killGroup = (child, signal) => {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); }
  catch(e) { if (e.code !== 'ESRCH') throw e; }
};

// Exactly one child owns the account's persistent Git root. Internal IDs
// are independent of client IDs, and only a final response is forwarded.
function openWorker(env, launch, timeoutMs) {
  const child = launch(env);
  let dead = false, seq = 0, pending = null, closed = false, closePromise;
  child.stdin.on('error', () => {});
  const exit = new Promise(resolve => {
    child.once('error', () => { dead = true; pending?.reject(new Error('MCP child failed')); });
    child.once('close', () => {
      dead = closed = true;
      pending?.reject(new Error('MCP child exited; outcome may be unknown'));
      try { killGroup(child, 'SIGKILL'); } catch { /* close verifies below */ }
      resolve();
    });
  });
  function write(message) {
    if (dead) return Promise.reject(new Error('MCP worker unavailable'));
    return new Promise((resolve, reject) => child.stdin.write(JSON.stringify(message) + '\n', err => err ? reject(err) : resolve()));
  }
  async function stop() {
    if (closePromise) return closePromise;
    dead = true;
    closePromise = (async () => {
      pending?.reject(new Error('MCP worker stopped; outcome may be unknown'));
      child.stdin.destroy();
      if (!closed) {
        killGroup(child, 'SIGTERM'); await Promise.race([exit, sleep(3000)]);
        if (!closed) { killGroup(child, 'SIGKILL'); await Promise.race([exit, sleep(3000)]); }
      }
      if (!closed) throw new Error('MCP worker termination unconfirmed');
      killGroup(child, 'SIGKILL');
    })();
    return closePromise;
  }
  void (async () => {
    try {
      for await (const line of messages(child.stdout)) {
        const message = JSON.parse(line);
        if (message.jsonrpc !== '2.0') throw new Error('Invalid upstream message');
        if (message.method) {
          // This narrow bridge does not advertise client sampling, roots or
          // elicitation. Respond to unexpected server requests, never forward
          // them to an unrelated HTTP client.
          if (Object.hasOwn(message, 'id')) await write(rpcError(message.id,-32601,'Server request not supported'));
          continue;
        }
        if (pending && message.id === pending.id) pending.resolve(message);
      }
    } catch {
      void stop().catch(() => {});
    }
  })();
  async function request(method, params) {
    if (dead || pending) throw new Error('MCP worker not available');
    const id = ++seq;
    let timer;
    try {
      const response = new Promise((resolve, reject) => {
        pending = {id,resolve,reject};
        timer = setTimeout(() => reject(new Error('MCP request timed out; outcome may be unknown')), timeoutMs);
      });
      // Attach a handler immediately: a synchronous pipe failure must not
      // leave an unhandled rejection when stopping the process.
      response.catch(() => {});
      await write({jsonrpc:'2.0',id,method,...(params === undefined ? {} : {params})});
      return await response;
    } catch (e) {
      await stop(); throw e;
    } finally {
      clearTimeout(timer); pending = null;
    }
  }
  return { request, notify: (method,params) => write({jsonrpc:'2.0',method,...(params === undefined ? {} : {params})}), stop, get dead(){return dead;} };
}

export function createHttpMcp({
  envFor, authorize, authChallenge=()=> 'Bearer', oauthEnabled=()=>false, allowedOrigin=()=>false,
  launch = env => spawn('/usr/local/bin/cnb-mcp.sh', [], { env, detached:true, stdio:['pipe','pipe','ignore'] }),
  idleMs = 10 * 60 * 1000, sessionMs = DEFAULT_SESSION_RECOVERY.idleSeconds * 1000, timeoutMs = 180000,
  maxWorkers = 64, maxPending = 16,
  sessionLimits=DEFAULT_SESSION_LIMITS,sessionRecovery={...DEFAULT_SESSION_RECOVERY,idleSeconds:sessionMs/1000},sessionNow=Date.now,onSessionReclaim=()=>{},
} = {}) {
  const accounts = new Map(), sessions=createSessionStore({limits:sessionLimits,recovery:sessionRecovery,now:sessionNow,onReclaim:onSessionReclaim});
  let closing = false;
  function slot(id) {
    if (!accounts.has(id)) accounts.set(id,{tail:Promise.resolve(),pending:0,worker:null,last:Date.now(),revoked:false});
    return accounts.get(id);
  }
  async function worker(entry,s) {
    if (s.revoked || closing) throw problem(401,'Connection disabled or changed');
    if (s.worker?.dead) { await s.worker.stop(); s.worker=null; }
    if (!s.worker) {
      const occupied = [...accounts.values()].filter(a => a.worker || a.starting).length;
      if (occupied >= maxWorkers) throw problem(503,'HTTP worker capacity reached; retry later');
      s.starting = true;
      try {
        const env = await envFor(entry);
        if(s.revoked || closing) throw problem(401,'Connection disabled or changed');
        s.worker = openWorker(env, launch, timeoutMs);
        const response = await s.worker.request('initialize',{protocolVersion:UPSTREAM_VERSION,capabilities:{},clientInfo:{name:'cnb-mcp-http-gateway',version:'2.0.0-candidate'}});
        if (response.error || !response.result?.capabilities?.tools) throw new Error('Upstream MCP does not expose tools');
        await s.worker.notify('notifications/initialized');
      } catch(e) {
        if (s.worker) { await s.worker.stop(); s.worker=null; }
        throw e;
      } finally { s.starting=false; }
    }
    return s.worker;
  }
  function enqueue(entry,fn) {
    if (closing) throw problem(503,'Gateway shutting down');
    const s=slot(entry.id);
    if (s.revoked) throw problem(401,'Connection disabled or changed');
    if (s.pending >= maxPending) throw problem(429,'Account request queue full');
    s.pending++;
    const task=s.tail.then(async () => {
      if(s.revoked || closing) throw problem(401,'Connection disabled or changed');
      return fn(s);
    }).finally(() => { s.pending--; s.last=Date.now(); });
    s.tail=task.catch(()=>{});
    return task;
  }
  const timer=setInterval(() => {
    const now=Date.now();
    for(const [id,s] of accounts) {
      if (!s.pending && now-s.last>idleMs) {
        // Do not race a new request with worker retirement.
        s.pending++;
        s.tail=s.tail.then(async()=>{
          if(s.worker) { await s.worker.stop(); s.worker=null; }
        }).catch(()=>{}).finally(()=>{s.pending--;s.last=Date.now(); if(!s.pending&&!s.worker&&!s.revoked) accounts.delete(id);});
      }
    }
  }, Math.min(idleMs,30000));
  timer.unref();
  let sessionTimer;
  function scheduleSessionSweep(policy){
    clearInterval(sessionTimer);sessionTimer=undefined;
    if(policy.autoEnabled){sessionTimer=setInterval(()=>sessions.sweep(),policy.sweepIntervalSeconds*1000);sessionTimer.unref();}
  }
  scheduleSessionSweep(sessionRecovery);

  async function invalidate(id) {
    sessions.invalidateAccount(id);
    const s=accounts.get(id);
    if(!s) return;
    s.revoked=true;
    // Cancel running requests; never retry a write after a lost response.
    if(s.worker) await s.worker.stop();
    await s.tail;
    if(s.worker) await s.worker.stop();
    accounts.delete(id);
  }
  function respond(res,status,body,headers={}) {
    res.writeHead(status,{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...(body === undefined?{}:{'Content-Type':'application/json; charset=utf-8'}),...headers});
    res.end(body===undefined?undefined:JSON.stringify(body));
  }
  async function read(req) {
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>2*1024*1024) throw problem(413,'MCP request too large');chunks.push(chunk);}
    try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw problem(400,'Invalid JSON');}
  }
  return {
    stats:()=>{
      const s=sessions.snapshot();
      return {workers:[...accounts.values()].filter(a=>a.worker&&!a.worker.dead).length,workerLimit:maxWorkers,
        sessions:s.total,sessionLimit:s.limits.global,accountSessionLimit:s.limits.perAccount,
        activeSessions:s.active,initializingSessions:s.initializing,expiredSessions:s.expired,
        evictedSessions:s.evicted,manualReclaimedSessions:s.manual,rejectedSessions:s.rejected,idleSessions:s.idle,waitingInitializationSessions:s.waitingInitialization,
        runningSessions:s.running,queuedSessions:s.queued,processingSessions:s.processing,sessionRecovery:s.recovery,sessionIdleSeconds:s.idleSeconds,
        initializationTimeoutSeconds:s.initializationSeconds,handshakeGraceSeconds:s.handshakeGraceSeconds,
        accountSessions:s.accounts};
    },
    setSessionLimits:value=>sessions.setLimits(value),
    setSessionRecovery(value){const policy=sessions.setRecovery(value);scheduleSessionSweep(policy);return policy;},
    listSessions:query=>sessions.list(query),
    previewReclaim:query=>sessions.preview(query),
    reclaimSessions:plan=>sessions.reclaim(plan),
    invalidate,
    async rotateCredential(entry,persist) {
      if(accounts.get(entry.id)?.pending) return false;
      await enqueue(entry,async account=>{
        if(account.worker){
          await account.worker.stop();
          account.worker=null;
        }
        await persist();
      });
      return true;
    },
    async handle(req,res,path='/mcp') {
      let releaseSession;
      try {
        // No browser CORS interface is offered; absent Origin is normal for
        // native clients. Browser callers are rejected even with a token.
        if(req.headers.origin&&!allowedOrigin(req.headers.origin)) throw problem(403,'Origin not allowed');
        if(closing) throw problem(503,'Gateway shutting down');
        const entry=authorize(req.headers.authorization,path);
        if(!entry) return respond(res,401,{error:'Unauthorized'},{'WWW-Authenticate':authChallenge(path,!!req.headers.authorization)});
        const sessionId=req.headers['mcp-session-id'];
        const version=req.headers['mcp-protocol-version'];
        if(version&&!VERSIONS.has(version)) throw problem(400,'Unsupported MCP protocol version');
        const session=sessionId?sessions.lookup(sessionId):null;
        const authIdentity=entry.oauthFamily||'direct';
        if(sessionId&&(!session||session.account!==entry.id||session.authIdentity!==authIdentity||session.path!==path)) throw problem(404,'Unknown MCP session');
        if(session&&version&&version!==session.version) throw problem(400,'MCP protocol version mismatch');
        if(req.method==='GET') return respond(res,405,undefined,{Allow:'POST, DELETE'});
        if(req.method==='DELETE'){
          if(!session) throw problem(400,'MCP session required');
          sessions.delete(sessionId);return respond(res,204);
        }
        if(req.method!=='POST')return respond(res,405,undefined,{Allow:'POST, DELETE'});
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw problem(415,'JSON required');
        const accept=req.headers.accept||'';
        if(!accept.includes('application/json')&&!accept.includes('*/*'))throw problem(406,'Accept application/json required');
        // Pin before the first await, including slow bodies and queued jobs.
        // An aborted HTTP client does not cancel an already accepted tool call.
        if(session)releaseSession=sessions.pin(session);
        const msg=await read(req);
        // Check authorization again after the potentially slow request body.
        if(authorize(req.headers.authorization,path)?.id!==entry.id)throw problem(401,'Connection disabled or changed');
        if(!msg||Array.isArray(msg)||msg.jsonrpc!=='2.0'||typeof msg.method!=='string'||(Object.hasOwn(msg,'id')&&!['number','string'].includes(typeof msg.id)))throw problem(400,'Invalid JSON-RPC message');
        const hasId=Object.hasOwn(msg,'id');
        if(msg.method==='initialize'&&hasId){
          if(sessionId)throw problem(400,'Initialize without session ID');
          if(!msg.params||typeof msg.params.protocolVersion!=='string')throw problem(400,'Protocol version required');
          const selected=VERSIONS.has(msg.params.protocolVersion)?msg.params.protocolVersion:DEFAULT_VERSION;
          const created=sessions.create({account:entry.id,authIdentity,path,version:selected});
          if(!created)throw Object.assign(problem(429,'MCP session capacity reached; no reclaimable idle sessions; retry later'),{retryAfter:5});
          const id=created.id;
          return respond(res,200,{jsonrpc:'2.0',id:msg.id,result:{protocolVersion:selected,capabilities:{tools:{}},serverInfo:{name:'cnb-mcp-gateway',version:'2.0.0-candidate'}}},{'Mcp-Session-Id':id});
        }
        if(!session)throw problem(400,'MCP session required');
        if(!sessions.isCurrent(session))throw problem(404,'Unknown MCP session');
        if(!hasId){
          if(msg.method==='notifications/initialized'){session.initialized=true;return respond(res,202);}
          // JSON-only mode does not advertise progress or cancellation.
          return respond(res,202);
        }
        if(msg.method==='ping')return respond(res,200,{jsonrpc:'2.0',id:msg.id,result:{}});
        if(!session.initialized)throw problem(400,'Send notifications/initialized first');
        if(!['tools/list','tools/call'].includes(msg.method))return respond(res,200,rpcError(msg.id,-32601,'Method not supported'));
        releaseSession.setPhase('queued');
        const result=await enqueue(entry,async s=>{
          releaseSession.setPhase('running');
          if(!sessions.isCurrent(session))throw problem(401,'Session revoked');
          const current=authorize(req.headers.authorization,path);
          if(!current||current.id!==entry.id)throw problem(401,'Session revoked');
          const w=await worker(current,s);
          // A deleted session may be revoked while a worker is initializing.
          if(s.revoked||!sessions.isCurrent(session)||authorize(req.headers.authorization,path)?.id!==entry.id)throw problem(401,'Session revoked');
          return w.request(msg.method,msg.params);
        });
        if(authorize(req.headers.authorization,path)?.id!==entry.id||!sessions.isCurrent(session))throw problem(401,'Session revoked');
        if(msg.method==='tools/list'&&oauthEnabled()&&Array.isArray(result.result?.tools)){
          const securitySchemes=[{type:'oauth2',scopes:['mcp']}];
          result.result={...result.result,tools:result.result.tools.map(tool=>({...tool,securitySchemes,_meta:{...tool._meta,securitySchemes}}))};
        }
        return respond(res,200,{...result,id:msg.id});
      } catch(e) {
        if(!res.headersSent)respond(res,e.status||502,{error:e.status?e.message:'MCP worker failed; operation outcome may be unknown. Inspect before retrying.'},e.status===401?{'WWW-Authenticate':authChallenge(path,true)}:e.retryAfter?{'Retry-After':String(e.retryAfter)}:{});
        else res.end();
      }finally{releaseSession?.();}
    },
    async close(){closing=true;clearInterval(timer);clearInterval(sessionTimer);await Promise.all([...accounts.keys()].map(invalidate));sessions.clear();},
  };
}
