import { randomUUID } from 'node:crypto';

export const DEFAULT_SESSION_LIMITS=Object.freeze({perAccount:1024,global:2048});
export const MAX_ACCOUNT_SESSIONS=4096,MAX_GLOBAL_SESSIONS=32768;
export const DEFAULT_SESSION_RECOVERY=Object.freeze({autoEnabled:true,idleSeconds:600,initializationSeconds:60,sweepIntervalSeconds:30});
export const DEFAULT_MANUAL_MIN_IDLE_SECONDS=300,MAX_MANUAL_MIN_IDLE_SECONDS=86400;
export function validateManualMinIdleSeconds(value){
  if(!Number.isInteger(value)||value<0||value>MAX_MANUAL_MIN_IDLE_SECONDS)throw new Error('Minimum idle time must be an integer 0–86400 seconds');
  return value;
}
export function validateSessionLimits(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2||
    !Number.isInteger(value.perAccount)||!Number.isInteger(value.global)||
    value.perAccount<1||value.perAccount>MAX_ACCOUNT_SESSIONS||
    value.global<value.perAccount||value.global>MAX_GLOBAL_SESSIONS)
    throw new Error('Session limits must be integers: perAccount 1–4096, global perAccount–32768');
  return {perAccount:value.perAccount,global:value.global};
}
export function validateSessionRecovery(value){
  const bounded=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==4||
    typeof value.autoEnabled!=='boolean'||!bounded(value.idleSeconds,60,86400)||
    !bounded(value.initializationSeconds,15,600)||!bounded(value.sweepIntervalSeconds,5,300))
    throw new Error('Invalid session recovery policy: idle 60–86400s, initialization 15–600s, sweep 5–300s');
  return {autoEnabled:value.autoEnabled,idleSeconds:value.idleSeconds,initializationSeconds:value.initializationSeconds,sweepIntervalSeconds:value.sweepIntervalSeconds};
}
export const SESSION_STATES=['running','queued','processing','initializing','idle'];
export const SESSION_SORTS=['active','created-desc','created-asc','activity-desc','activity-asc'];

// Transport state only; never owns a worker or a workspace.
// The administrative handle is separate from the protocol session ID.
export function createSessionStore({
  limits=DEFAULT_SESSION_LIMITS,idleMs=DEFAULT_SESSION_RECOVERY.idleSeconds*1000,initializationMs=DEFAULT_SESSION_RECOVERY.initializationSeconds*1000,
  recovery={...DEFAULT_SESSION_RECOVERY,idleSeconds:idleMs/1000,initializationSeconds:initializationMs/1000},
  handshakeGraceMs=10000,now=Date.now,onReclaim=()=>{},
}={}){
  let caps=validateSessionLimits(limits),policy=validateSessionRecovery(recovery);
  const records=new Map(),handles=new Map(),byAccount=new Map(),counters=new Map();
  const totals={expired:0,evicted:0,manual:0,rejected:0};
  const empty=()=>({total:0,active:0,initializing:0,idle:0,waitingInitialization:0,running:0,queued:0,processing:0,expired:0,evicted:0,manual:0,rejected:0});
  function count(account,kind){
    if(!counters.has(account))counters.set(account,{expired:0,evicted:0,manual:0,rejected:0});
    counters.get(account)[kind]++;totals[kind]++;
  }
  function remove(s,reason){
    if(records.get(s.id)!==s)return false;
    records.delete(s.id);handles.delete(s.handle);
    const ids=byAccount.get(s.account);
    ids.delete(s.id);if(!ids.size)byAccount.delete(s.account);
    if(reason)count(s.account,reason);
    return true;
  }
  function report(reason,n){if(n>0)onReclaim(reason,n);}
  const expired=(s,t)=>s.inFlight===0&&(s.initialized?t-s.last>=policy.idleSeconds*1000:t-s.created>=policy.initializationSeconds*1000);
  const eligible=(s,t)=>s.inFlight===0&&(s.initialized||t-s.created>=handshakeGraceMs);
  const state=s=>s.runningRequests>0?'running':s.queuedRequests>0?'queued':s.inFlight>0?'processing':s.initialized?'idle':'initializing';
  function sweep(t=now()){
    let n=0;
    for(const s of records.values())if(expired(s,t)&&remove(s,'expired'))n++;
    report('expired',n);return n;
  }
  function lookup(id){
    const s=records.get(id);
    if(s&&expired(s,now())){remove(s,'expired');report('expired',1);return null;}
    return s||null;
  }
  function isCurrent(s){return !!s&&records.get(s.id)===s;}
  function pin(s){
    if(!isCurrent(s))throw new Error('Cannot pin missing MCP session');
    s.inFlight++;s.revision++;s.last=now();
    let released=false,phase='processing';
    const phaseKey=p=>p==='running'?'runningRequests':p==='queued'?'queuedRequests':null;
    const release=()=>{
      if(released)return;released=true;
      const key=phaseKey(phase);if(key)s[key]--;
      s.inFlight--;
      if(!isCurrent(s))return;
      s.last=now();s.revision++;
      records.delete(s.id);records.set(s.id,s);
      const ids=byAccount.get(s.account);ids.delete(s.id);ids.add(s.id);
    };
    release.setPhase=next=>{
      if(released||next===phase||!['processing','queued','running'].includes(next))return;
      const prevKey=phaseKey(phase),nextKey=phaseKey(next);
      if(prevKey)s[prevKey]--;if(nextKey)s[nextKey]++;
      phase=next;
    };
    return release;
  }
  function create({account,authIdentity,path,version}){
    const t=now();
    if((byAccount.get(account)?.size||0)>=caps.perAccount||records.size>=caps.global)sweep(t);
    const accountNeed=Math.max(0,(byAccount.get(account)?.size||0)+1-caps.perAccount);
    const globalNeed=Math.max(0,records.size+1-caps.global);
    const victims=new Set();
    const reject=()=>{count(account,'rejected');return null;};
    if(accountNeed){
      for(const id of byAccount.get(account)||[]){
        const s=records.get(id);
        if(eligible(s,t))victims.add(s);
        if(victims.size>=accountNeed)break;
      }
      if(victims.size<accountNeed)return reject();
    }
    if(victims.size<globalNeed){
      for(const s of records.values()){
        if(eligible(s,t))victims.add(s);
        if(victims.size>=globalNeed)break;
      }
      if(victims.size<globalNeed)return reject();
    }
    for(const s of victims)remove(s,'evicted');
    report('evicted',victims.size);
    const s={id:randomUUID(),handle:randomUUID(),account,authIdentity,path,version,initialized:false,created:t,last:t,inFlight:0,runningRequests:0,queuedRequests:0,revision:0};
    records.set(s.id,s);handles.set(s.handle,s);
    if(!byAccount.has(account))byAccount.set(account,new Set());
    byAccount.get(account).add(s.id);
    return s;
  }
  function snapshot(){
    // Monitoring is read-only. Periodic sweep is independently configurable.
    const accounts=Object.create(null),sum=empty();
    for(const [account,c] of counters)accounts[account]={...empty(),...c};
    for(const s of records.values()){
      const a=accounts[s.account]??(accounts[s.account]=empty());
      const status=state(s);
      a.total++;sum.total++;
      if(s.inFlight>0){a.active++;sum.active++;}
      if(!s.initialized){a.initializing++;sum.initializing++;}
      const key=status==='initializing'?'waitingInitialization':status;
      a[key]++;sum[key]++;
    }
    return {...sum,...totals,limits:{...caps},recovery:{...policy},idleSeconds:policy.idleSeconds,initializationSeconds:policy.initializationSeconds,handshakeGraceSeconds:handshakeGraceMs/1000,accounts};
  }
  function list({accountId='',status='',sort='active',offset=0,limit=25,createdWithin=0,activityWithin=0}={}){
    const t=now();
    const matched=[...records.values()].filter(s=>
      (!accountId||s.account===accountId)&&(!status||(status==='active'?s.inFlight>0:state(s)===status))&&
      (!createdWithin||t-s.created<=createdWithin*1000)&&(!activityWithin||t-s.last<=activityWithin*1000));
    const rank=s=>SESSION_STATES.indexOf(state(s));
    matched.sort((a,b)=>{
      if(sort==='created-desc')return b.created-a.created;
      if(sort==='created-asc')return a.created-b.created;
      if(sort==='activity-desc')return b.last-a.last;
      if(sort==='activity-asc')return a.last-b.last;
      return rank(a)-rank(b)||b.last-a.last;
    });
    const rows=matched.slice(offset,offset+limit).map(s=>({
      id:s.handle,shortId:s.handle.slice(0,8),accountId:s.account,status:state(s),
      createdAt:s.created,lastActivityAt:s.last,idleSeconds:s.inFlight?null:Math.max(0,Math.floor((t-s.last)/1000)),
      initialized:s.initialized,inFlight:s.inFlight,reclaimable:eligible(s,t),expired:expired(s,t),
      authType:s.authIdentity==='direct'?'Bearer':'OAuth',
    }));
    return {rows,total:matched.length,offset,limit};
  }
  function preview({scope,ids,accountId,minIdleSeconds=scope==='selected'?0:DEFAULT_MANUAL_MIN_IDLE_SECONDS}){
    const minimum=validateManualMinIdleSeconds(minIdleSeconds);
    const t=now(),plan=[];
    let examined=0,protectedCount=0,recentCount=0,missing=0;
    const selected=scope==='selected'?ids.map(id=>handles.get(id)):[...records.values()].filter(s=>scope!=='account'||s.account===accountId);
    for(const s of selected){
      examined++;
      if(!s){missing++;continue;}
      if(!eligible(s,t)){protectedCount++;continue;}
      if(t-s.last<minimum*1000){recentCount++;continue;}
      plan.push({handle:s.handle,revision:s.revision,minIdleSeconds:minimum});
    }
    return {plan,examined,protectedCount,recentCount,missing,minIdleSeconds:minimum,eligible:plan.length};
  }
  function reclaim(plan){
    const t=now(),result={previewCount:plan.length,reclaimed:0,skippedBusy:0,skippedChanged:0,skippedMissing:0,skippedProtected:0};
    // The candidate list is frozen at preview. Recheck and remove in the
    // same synchronous turn; activity since preview invalidates that target.
    for(const item of plan){
      const s=handles.get(item.handle);
      if(!s){result.skippedMissing++;continue;}
      if(s.inFlight){result.skippedBusy++;continue;}
      if(s.revision!==item.revision){result.skippedChanged++;continue;}
      if(!eligible(s,t)||t-s.last<item.minIdleSeconds*1000){result.skippedProtected++;continue;}
      if(remove(s,'manual'))result.reclaimed++;
    }
    return result;
  }
  return {
    create,lookup,isCurrent,pin,sweep,snapshot,list,preview,reclaim,
    setLimits(value){caps=validateSessionLimits(value);return {...caps};},
    setRecovery(value){policy=validateSessionRecovery(value);return {...policy};},
    delete(id){const s=records.get(id);return s?remove(s):false;},
    invalidateAccount(account){for(const id of byAccount.get(account)||[])remove(records.get(id));},
    clear(){records.clear();handles.clear();byAccount.clear();counters.clear();},
  };
}
