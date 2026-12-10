import { randomUUID } from 'node:crypto';

export const DEFAULT_SESSION_LIMITS=Object.freeze({perAccount:256,global:2048});
export const MAX_ACCOUNT_SESSIONS=4096,MAX_GLOBAL_SESSIONS=32768;
export function validateSessionLimits(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2||
    !Number.isInteger(value.perAccount)||!Number.isInteger(value.global)||
    value.perAccount<1||value.perAccount>MAX_ACCOUNT_SESSIONS||
    value.global<value.perAccount||value.global>MAX_GLOBAL_SESSIONS)
    throw new Error('Session limits must be integers: perAccount 1–4096, global perAccount–32768');
  return {perAccount:value.perAccount,global:value.global};
}

// Lightweight transport records only. Neither a worker nor a Git workspace
// belongs to an HTTP session. All admission/removal/pinning is synchronous.
export function createSessionStore({
  limits=DEFAULT_SESSION_LIMITS,idleMs=30*60*1000,initializationMs=60000,
  handshakeGraceMs=10000,now=Date.now,
}={}){
  let caps=validateSessionLimits(limits);
  // Map/Set insertion order is least recently used first. Move a record to
  // the tail only when its accepted request finishes.
  const records=new Map(),byAccount=new Map(),counters=new Map();
  const totals={expired:0,evicted:0,rejected:0};
  const empty=()=>({total:0,active:0,initializing:0,expired:0,evicted:0,rejected:0});
  function count(account,kind){
    if(!counters.has(account))counters.set(account,{expired:0,evicted:0,rejected:0});
    counters.get(account)[kind]++;totals[kind]++;
  }
  function remove(s,reason){
    if(records.get(s.id)!==s)return false;
    records.delete(s.id);
    const ids=byAccount.get(s.account);
    ids.delete(s.id);if(!ids.size)byAccount.delete(s.account);
    if(reason)count(s.account,reason);
    return true;
  }
  function expired(s,t){
    return s.inFlight===0&&(s.initialized?t-s.last>=idleMs:t-s.created>=initializationMs);
  }
  function sweep(t=now()){
    for(const s of records.values())if(expired(s,t))remove(s,'expired');
  }
  function lookup(id){
    const s=records.get(id);
    if(s&&expired(s,now())){remove(s,'expired');return null;}
    return s||null;
  }
  function isCurrent(s){return !!s&&records.get(s.id)===s;}
  function pin(s){
    if(!isCurrent(s))throw new Error('Cannot pin missing MCP session');
    s.inFlight++;
    let released=false;
    return ()=>{
      if(released)return;released=true;
      s.inFlight--;
      if(!isCurrent(s))return;
      s.last=now();
      records.delete(s.id);records.set(s.id,s);
      const ids=byAccount.get(s.account);ids.delete(s.id);ids.add(s.id);
    };
  }
  function create({account,authIdentity,path,version}){
    const t=now();
    if((byAccount.get(account)?.size||0)>=caps.perAccount||records.size>=caps.global)sweep(t);
    const accountNeed=Math.max(0,(byAccount.get(account)?.size||0)+1-caps.perAccount);
    const globalNeed=Math.max(0,records.size+1-caps.global);
    // Plan before deleting: if either limit cannot be satisfied, do not
    // needlessly evict unrelated idle sessions. Active/queued/read-in-flight
    // requests are never candidates; fresh handshakes also get a grace period.
    const victims=new Set();
    const eligible=s=>s.inFlight===0&&(s.initialized||t-s.created>=handshakeGraceMs);
    const reject=()=>{count(account,'rejected');return null;};
    if(accountNeed){
      for(const id of byAccount.get(account)||[]){
        const s=records.get(id);
        if(eligible(s))victims.add(s);
        if(victims.size>=accountNeed)break;
      }
      if(victims.size<accountNeed)return reject();
    }
    if(victims.size<globalNeed){
      for(const s of records.values()){
        if(eligible(s))victims.add(s);
        if(victims.size>=globalNeed)break;
      }
      if(victims.size<globalNeed)return reject();
    }
    for(const s of victims)remove(s,'evicted');
    const s={id:randomUUID(),account,authIdentity,path,version,initialized:false,created:t,last:t,inFlight:0};
    records.set(s.id,s);
    if(!byAccount.has(account))byAccount.set(account,new Set());
    byAccount.get(account).add(s.id);
    return s;
  }
  function snapshot(){
    sweep();
    const accounts=Object.create(null);
    for(const [account,c] of counters)accounts[account]={...empty(),...c};
    let active=0,initializing=0;
    for(const s of records.values()){
      const a=accounts[s.account]??(accounts[s.account]=empty());
      a.total++;
      if(s.inFlight>0){a.active++;active++;}
      if(!s.initialized){a.initializing++;initializing++;}
    }
    return {total:records.size,active,initializing,...totals,limits:{...caps},idleSeconds:idleMs/1000,initializationSeconds:initializationMs/1000,handshakeGraceSeconds:handshakeGraceMs/1000,accounts};
  }
  return {
    create,lookup,isCurrent,pin,sweep,snapshot,
    setLimits(value){caps=validateSessionLimits(value);return {...caps};},
    delete(id){const s=records.get(id);return s?remove(s):false;},
    invalidateAccount(account){for(const id of byAccount.get(account)||[])remove(records.get(id));},
    clear(){records.clear();byAccount.clear();counters.clear();},
  };
}
