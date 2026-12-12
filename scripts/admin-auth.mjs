import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

const derive=promisify(scrypt);
const options={N:32768,r:8,p:1,maxmem:48*1024*1024};
const min=16,max=256;
const lifetime=8*60*60*1000,idle=30*60*1000;
const hash=value=>createHash('sha256').update(value).digest('hex');
const validPassword=value=>typeof value==='string'&&Buffer.byteLength(value)>=min&&Buffer.byteLength(value)<=max&&!/[\x00-\x1f\x7f]/.test(value);
const error=(status,message)=>Object.assign(new Error(message),{status,public:true});
async function record(password){
  if(!validPassword(password))throw error(400,'Password must be 16–256 UTF-8 bytes without control characters');
  const salt=randomBytes(32);
  const key=await derive(password,salt,32,options);
  return {version:1,algorithm:'scrypt',salt:salt.toString('hex'),hash:key.toString('hex')};
}
function validateRecord(value){
  if(value?.version!==1||value.algorithm!=='scrypt'||!/^[0-9a-f]{64}$/.test(value.salt)||!/^[0-9a-f]{64}$/.test(value.hash))throw new Error('Invalid administrator password record');
  return value;
}
async function verify(password,stored){
  // Bound request memory, and use a fixed dummy input for malformed passwords.
  const good=validPassword(password);
  const derived=await derive(good?password:'invalid-password-placeholder',Buffer.from(stored.salt,'hex'),32,options);
  return timingSafeEqual(derived,Buffer.from(stored.hash,'hex'))&&good;
}
export async function createAdminAuth({root,bootstrapPassword,atomicWrite,now=Date.now}){
  const path=join(root,'admin-auth.json');
  let stored;
  try{stored=validateRecord(JSON.parse(await fs.readFile(path,'utf8')));}
  catch(e){
    if(e.code!=='ENOENT')throw e;
    if(!validPassword(bootstrapPassword))throw new Error('Initial GATEWAY_ADMIN_PASSWORD or legacy GATEWAY_ADMIN_TOKEN (16–256 bytes) required');
    stored=await record(bootstrapPassword);
    await atomicWrite(path,JSON.stringify(stored));
  }
  const sessions=new Map();
  let busy=false,failures=[];
  function prune(){
    const t=now();
    for(const [id,s] of sessions)if(t>=s.expires||t-s.last>=idle)sessions.delete(id);
    failures=failures.filter(t0=>t-t0<60000);
  }
  function session(header,touch=true){
    prune();
    if(typeof header!=='string'||!/^Bearer adm_[A-Za-z0-9_-]{43}$/.test(header))return null;
    const id=hash(header.slice(7)),s=sessions.get(id);
    if(s&&touch)s.last=now();
    return s?id:null;
  }
  function requireAdmin(header){if(!session(header))throw error(401,'Unauthorized');}
  function issue(){
    prune();
    while(sessions.size>=16)sessions.delete(sessions.keys().next().value);
    const value='adm_'+randomBytes(32).toString('base64url');
    sessions.set(hash(value),{last:now(),expires:now()+lifetime});
    return {sessionToken:value,expiresIn:lifetime/1000};
  }
  async function guarded(fn){
    prune();
    if(busy||failures.length>=8)throw error(429,'Too many authentication attempts; retry later');
    busy=true;
    try{return await fn();}
    finally{busy=false;}
  }
  function bad(){failures.push(now());throw error(401,'Invalid administrator credentials');}
  return {
    authorized:header=>!!session(header),
    requireAdmin,
    async login(input){
      return guarded(async()=>{
        const verified=await verify(input?.password,stored);
        if(input?.username!=='admin'||!verified)bad();
        return issue();
      });
    },
    logout(header){
      const id=session(header,false);
      if(id)sessions.delete(id);
    },
    async change(header,input){
      requireAdmin(header);
      if(!validPassword(input?.newPassword))throw error(400,'New password must be 16–256 UTF-8 bytes without control characters');
      return guarded(async()=>{
        if(!await verify(input?.currentPassword,stored))bad();
        requireAdmin(header);
        const next=await record(input.newPassword);
        requireAdmin(header);
        await atomicWrite(path,JSON.stringify(next));
        stored=next;
        sessions.clear();
      });
    },
    close(){sessions.clear();}
  };
}

/** Opt-in, per-request authentication from a private, OIDC-authenticated reverse proxy.
 * The proxy must overwrite both identity headers, enforce the administrator role,
 * and never send the key to public MCP routes. Do not issue a reusable SSO bearer.
 */
export function createProxyAdminAuth({key,origin}={}){
  if(!key&&!origin)return Object.assign(()=>false,{trustedIdentity:()=>false,trustedNavigation:()=>false});
  if(!/^[a-f0-9]{64}$/i.test(key||''))throw new Error('GATEWAY_SSO_PROXY_KEY must be 64 hex characters');
  let u;
  try{u=new URL(origin);}catch{throw new Error('GATEWAY_SSO_ORIGIN must be an HTTPS origin');}
  if(u.protocol!=='https:'||u.origin!==origin||u.username||u.password)throw new Error('GATEWAY_SSO_ORIGIN must be an HTTPS origin without trailing slash');
  const expected=Buffer.from(key,'hex');
  const trustedIdentity=req=>{
    const h=req.headers;
    const supplied=h['x-agent-os-admin-key'];
    if(typeof supplied!=='string'||!/^[a-f0-9]{64}$/i.test(supplied)||!timingSafeEqual(Buffer.from(supplied,'hex'),expected))return false;
    const subject=h['x-agent-os-admin-user'];
    if(typeof subject!=='string'||!subject.trim()||subject.length>256||/[\x00-\x1f\x7f,]/.test(subject))return false;
    return true;
  };
  const authorize=req=>{
    if(!trustedIdentity(req))return false;
    const h=req.headers;
    // Custom header prevents cross-origin forms; exact Origin additionally gates mutations.
    if(h['x-agent-os-csrf']!=='1')return false;
    if(!['GET','HEAD'].includes(req.method)&&h.origin!==origin)return false;
    return true;
  };
  // Navigation to the HTML shell is not a write and has no custom browser header.
  // Never use this helper to authorize API requests.
  return Object.assign(authorize,{trustedIdentity,trustedNavigation:req=>req.method==='GET'&&trustedIdentity(req)});
}
