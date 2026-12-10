// Read-only probe for an already-running CNB MCP container. No tunnel or MCP child is started.
'use strict';
const fs = require('fs'), cp = require('child_process'), path = require('path'), crypto = require('crypto');
const E = process.env, args = process.argv.slice(2), network = args.includes('network'), verify = args.includes('verify');
const nonce = args.find(a=>/^nonce=[a-f0-9]{64}$/.test(a))?.slice(6);
const cap = 128*1024, deadline = Date.now()+75000;
const knownTools = ['cnb_run','cnb_status','cnb_login','cnb_guide',...['clone','fetch','checkout','status','diff','read','write','apply_patch','commit','push','cleanup','list_workspaces','gc'].map(x=>'cnb_git_'+x)];
const result={schema:1, config:{}, health:{}, workspaces:[], scan:{complete:true,roots:0,seen:0}, network:{}};
function run(bin, argv, opts={}) {
  const left=deadline-Date.now(); if(left<200) return {ok:false,code:'budget',out:'',err:''};
  const p=cp.spawnSync(bin,argv,{encoding:'utf8',timeout:Math.min(left,opts.timeout||3500),maxBuffer:cap,killSignal:'SIGKILL',env:opts.env||E,cwd:opts.cwd,input:opts.input,stdio:['pipe','pipe','pipe']});
  return {ok:p.status===0&&!p.error,code:p.error?.code==='ETIMEDOUT'?'timeout':p.error?'unavailable':Number.isInteger(p.status)?p.status:'unavailable',out:p.stdout||'',err:p.stderr||''};
}
function parse(s){try{return JSON.parse(s)}catch{return null}}
function stat(p){try{return fs.lstatSync(p)}catch{return null}}
function read(p){try{return fs.readFileSync(p,'utf8').trim()}catch{return ''}}
function numeric(s){return /^\d+$/.test(s)&&Number.isSafeInteger(Number(s))?Number(s):null}
function safeVersion(s){const m=s.match(/(?:^|\s|v)(\d+\.\d+\.\d+)(?=\s|$|[-+])/);return m?m[1]:null}
function enumVal(x, allowed){return allowed.includes(x)?x:'unknown'}
function curl(url,{proxy,head=false,auth=false,body=false}={}) {
  // Secrets go through stdin config, never argv; ignore .curlrc and disable redirects.
  let cfg=''; const argv=['-q','--silent','--show-error','--connect-timeout','3','--max-time','6','--max-filesize','131072','--proto','=http,https','--output',body?'-':'/dev/null','--write-out','\n%{http_code} %{http_connect}','--config','-'];
  const quoted=x=>'"'+x.replace(/\\/g,'\\\\').replace(/"/g,'\\"')+'"';
  if(proxy){try{const u=new URL(proxy);if(!['http:','https:'].includes(u.protocol)||!u.hostname||/[\x00-\x1f\x7f]/.test(proxy)||u.pathname!=='/'||u.search||u.hash)throw Error();}catch{return {http:0,connect:0,error:'proxy_config'}}cfg+='proxy = '+quoted(proxy)+'\nnoproxy = ""\n';}
  else cfg+='noproxy = "*"\n';
  if(auth){if(!E.CNB_TOKEN||/[\x00-\x1f\x7f]/.test(E.CNB_TOKEN))return {http:0,connect:0,error:'missing_or_invalid_token'};cfg+='header = '+quoted('Authorization: Bearer '+E.CNB_TOKEN)+'\nheader = "Accept: application/json"\n';}
  if(head)argv.push('--head');argv.push(url);
  const r=run('curl',argv,{input:cfg,timeout:7500});const m=r.out.match(/\n(\d{3}) (\d{3})$/);
  const errors={5:'proxy_dns',6:'dns',7:'connect',28:'timeout',35:'tls',51:'tls',52:'empty_reply',55:'send',56:'reset_or_connect',60:'tls_verify',63:'size_limit',97:'proxy_handshake'};
  return {http:m?Number(m[1]):0,connect:m?Number(m[2]):0,error:r.ok?null:errors[r.code]||'unavailable',...(body?{body:m?r.out.slice(0,m.index):''}:{})};
}
function health(endpoint){const r=curl('http://127.0.0.1:8080'+endpoint,{body:true});const j=parse(r.body);const base={http:r.http,error:r.error};if(!j||typeof j!=='object')return base;
  const states=['not_observed','initialized','server_discovered','discovered','pending','failed','complete','disabled','ready','polling','waiting','backoff','idle','active','paused','connected','degraded','healthy','unavailable','error','ok','retrying'];
  const status=enumVal(j.status,['ok','degraded','unknown','disabled','error','healthy','unhealthy']); const d=j.details||{};
  const out={...base,status,state:enumVal(j.state,states)};
  if(endpoint==='/health/control-plane'){const ts=Date.parse(d.last_success);out.last_success_observed=Number.isFinite(ts);if(Number.isFinite(ts))out.last_success_age_seconds=Math.max(0,Math.floor((Date.now()-ts)/1000));}
  if(endpoint==='/health/mcp'){
    const t=d.tools_list||{}; const names=t.names||t.tool_names||t.tools||[];
    out.initialize=d.initialize?.ok===true;out.server_discover=d.server_discover?.ok===true;
    out.catalog_complete=t.complete===true&&!t.partial&&!t.limited&&!j.limited;out.catalog_observed=out.catalog_complete||t.partial===true||Array.isArray(names)&&names.length>0;
    if(Array.isArray(names)){const set=new Set(names.map(x=>typeof x==='string'?x:x?.name));out.expected_seen=knownTools.filter(x=>set.has(x)).length;out.workspace_discovery_seen=set.has('cnb_git_list_workspaces');out.missing_expected=out.catalog_complete?knownTools.filter(x=>!set.has(x)):[];}
  }
  // Only fixed enum, boolean and numeric evidence. Never store body, URL, message or IDs.
  for(const k of ['reason_code','failure_category','last_failure_category','last_error_category']) {const v=j[k]??d[k];if(v!==undefined)out[k]=enumVal(v,['network_error','unauthorized','forbidden','authentication','permission_denied','http_401','http_403','http_429','http_5xx','timeout','rate_limited','dns_error','tls_error','poll_failed','upload_failed','stdio_not_observed','backpressure','none','unknown','discovery_failed','http_error','request_error','canceled']);}
  for(const k of ['poll_attempts','poll_successes','poll_failures','successful_polls','failed_polls','consecutive_failures','depth','capacity','active_operations','active_uploads','last_http_status','http_status','last_status_code','oldest_active_age_seconds','attempts','retries','accepted','completed','terminal_failures','in_progress','active','pool_limit','failures','timeouts'])if(Number.isSafeInteger(d[k])&&d[k]>=0)out[k]=d[k];
  return out;
}
function du(p){const r=run('du',['-s','-B1','--',p],{timeout:3500});return r.ok?numeric(r.out.split(/\s/)[0]):null}
const baseEnv={PATH:E.PATH||'/usr/local/bin:/usr/bin:/bin',HOME:'/nonexistent',XDG_CONFIG_HOME:'/nonexistent',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_LFS_SKIP_SMUDGE:'1',GIT_ATTR_NOSYSTEM:'1',GIT_NO_LAZY_FETCH:'1'};
const settings=['--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c','core.preloadIndex=false','-c','maintenance.auto=false','-c','gc.auto=0','-c','protocol.allow=never','-c','submodule.recurse=false','-c','fetch.recurseSubmodules=false'];
const rootPattern=/^cnb-git-[A-Za-z0-9]+$/, idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function inspect(dir,remoteBudget){
  const w={number:result.workspaces.length+1,risk:'UNVERIFIED',dirty:null,local_branches:null,disk_bytes:null,remote:'not_checked'};
  // No git dir indirection, hooks, filters, alternate object DB or arbitrary local config.
  if(!stat(path.join(dir,'.git'))?.isDirectory()||!stat(path.join(dir,'.git/config'))?.isFile()){w.reason='incomplete_checkout';return w}
  const git=(a,opts={})=>run('git',[...settings,...a],{cwd:dir,env:baseEnv,...opts});
  const config=git(['config','--local','--no-includes','--name-only','--list']);
  const allowed=/^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.origin\.(url|fetch)|branch\.[A-Za-z0-9._/-]+\.(remote|merge))$/i;
  if(!config.ok||config.out.trim().split('\n').some(k=>!allowed.test(k))||['objects/info/alternates','objects/info/http-alternates','config.worktree','index.lock','shallow.lock','packed-refs.lock'].some(p=>stat(path.join(dir,'.git',p)))){w.reason='nonstandard_or_busy_git_config';return w}
  const head=git(['rev-parse','--verify','HEAD']), branch=git(['branch','--show-current']), refs=git(['for-each-ref','--format=%(refname)%09%(objectname)','refs/heads/']);
  const index=git(['ls-files','--stage']);
  if(!head.ok||!branch.ok||!refs.ok||!index.ok||/^160000 /m.test(index.out)){w.reason='git_read_failed_or_submodule';return w}
  const flags=git(['ls-files','-v']);if(!flags.ok||/^[a-zS] /m.test(flags.out)){w.reason='hidden_index_flags';return w}
  const status=git(['status','--porcelain','--untracked-files=all','--ignored=matching','--ignore-submodules=all']);
  if(!status.ok){w.reason='status_failed';return w}
  w.dirty=Boolean(status.out);w.detached=!branch.out.trim();w.disk_bytes=du(dir);
  const locals=refs.out.trim().split('\n').filter(Boolean).map(x=>x.split('\t'));w.local_branches=locals.length;
  if(w.dirty){w.risk='DIRTY';return w}
  if(!verify||!network||remoteBudget.count>=3){w.reason='live_remote_not_checked';return w}
  const origin=git(['config','--local','--no-includes','--get-all','remote.origin.url']);
  if(!origin.ok||!/^https:\/\/cnb\.cool\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)+[A-Za-z0-9_][A-Za-z0-9_.-]*\.git\n?$/.test(origin.out)){w.reason='origin_not_approved';return w}
  if(!E.CNB_TOKEN){w.reason='missing_cnb_token';return w}
  remoteBudget.count++;
  // Same fixed host, TLS, credential helper and exact live tip comparison as native-git.
  const remote=run('timeout',['-k','1','15','git','--no-optional-locks','-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false','-c','http.sslVerify=true','-c','http.lowSpeedLimit=1','-c','http.lowSpeedTime=5','-c','credential.helper=','-c','credential.https://cnb.cool.helper=!cnb git-credential','-c','credential.https://cnb.cool.useHttpPath=true','ls-remote','--heads',origin.out.trim()],{cwd:'/',env:{...baseEnv,CNB_TOKEN:E.CNB_TOKEN,CNB_API_ENDPOINT:'https://api.cnb.cool',GIT_CEILING_DIRECTORIES:'/'},timeout:17000});
  if(!remote.ok){w.remote='unverified';w.reason='remote_query_failed';return w}
  const map=new Map(remote.out.trim().split('\n').filter(Boolean).map(x=>{const [sha,ref]=x.split('\t');return [ref,sha]}));
  const hs=head.out.trim(), bn=branch.out.trim();const saved=locals.every(([ref,sha])=>map.get(ref)===sha)&&(bn?map.get('refs/heads/'+bn)===hs:[...map.values()].includes(hs));
  // Check again after network to narrow (not eliminate) concurrent edit race.
  const end=git(['status','--porcelain','--untracked-files=all','--ignored=matching','--ignore-submodules=all']);const h2=git(['rev-parse','--verify','HEAD']),r2=git(['for-each-ref','--format=%(refname)%09%(objectname)','refs/heads/']),b2=git(['branch','--show-current']);
  if(!end.ok||!h2.ok||!r2.ok||!b2.ok||h2.out!==head.out||r2.out!==refs.out||b2.out!==branch.out){w.reason='concurrent_or_failed_recheck';return w}
  if(end.out){w.dirty=true;w.risk='DIRTY';return w}
  w.remote=saved?'saved':'not_confirmed';w.risk=saved?'REMOTE_SAVED_SNAPSHOT':'REMOTE_NOT_CONFIRMED';return w;
}
function scan(){const roots=[...new Set([E.CNB_GIT_WORKSPACE_ROOT||'/git-workspaces','/git-workspaces','/tmp'])];const budget={count:0};let foundBase=false;
  for(const base of roots){if(!path.isAbsolute(base)){result.scan.complete=false;continue}const s=stat(base);if(!s){if(base===roots[0])result.scan.complete=false;continue}if(!s.isDirectory()||fs.realpathSync(base)!==path.resolve(base)){result.scan.complete=false;continue}if(base===roots[0])foundBase=true;
    let dirs;try{dirs=fs.readdirSync(base,{withFileTypes:true})}catch{result.scan.complete=false;continue}
    for(const entry of dirs){if(!rootPattern.test(entry.name))continue;if(!entry.isDirectory()){result.scan.complete=false;continue}result.scan.roots++;const rp=path.join(base,entry.name);let entries;try{entries=fs.readdirSync(rp,{withFileTypes:true})}catch{result.scan.complete=false;continue}for(const x of entries){if(x.name==='home'&&x.isDirectory())continue;if(!idPattern.test(x.name)||!x.isDirectory()){result.scan.complete=false;continue}result.scan.seen++;if(result.workspaces.length>=30||Date.now()>deadline-10000){result.scan.complete=false;continue}result.workspaces.push(inspect(path.join(rp,x.name),budget));}}
  }result.scan.complete&&=foundBase;result.scan.remote_queries=budget.count;
  result.scan.volume_usage_bytes=foundBase?du(roots[0]):null;
}
function doctor(){const v=run('/usr/local/bin/tunnel-client',['--version']);const version=safeVersion(v.out+' '+v.err);result.version=version;result.node_major=Number(process.versions.node.split('.')[0]);result.git_version=safeVersion(run('git',['--version']).out);result.cnb_version=safeVersion(run('cnb',['--version']).out);
  if(version!=='0.0.22'||E.MCP_COMMAND!=='/usr/local/bin/cnb-mcp.sh'||E.MCP_SERVER_URL||E.HEALTH_UNIX_SOCKET||Object.keys(E).some(k=>/^(TUNNEL_CLIENT_(CONFIG|PROFILE)|CONTROL_PLANE_(BASE_URL|RESIDENCY)|MCP_(CHANNEL|SERVER_URL))/.test(k)&&E[k])){result.doctor={status:'SKIPPED_CUSTOM_OR_VERSION'};return}
  // Isolated config, no profile, no unix socket, ephemeral loopback port. For STDIO doctor only checks executable, never starts it or polls.
  const env={PATH:baseEnv.PATH,HOME:'/nonexistent',XDG_CONFIG_HOME:'/nonexistent',CONTROL_PLANE_TUNNEL_ID:E.CONTROL_PLANE_TUNNEL_ID||'',CONTROL_PLANE_API_KEY:E.CONTROL_PLANE_API_KEY||'',MCP_COMMAND:E.MCP_COMMAND,HEALTH_LISTEN_ADDR:'127.0.0.1:0'};
  if(E.CONTROL_PLANE_HTTP_PROXY)env.CONTROL_PLANE_HTTP_PROXY=E.CONTROL_PLANE_HTTP_PROXY;
  const r=run('/usr/local/bin/tunnel-client',['doctor','--json','--explain','--health.listen-addr','127.0.0.1:0'],{env,timeout:6000});const j=parse(r.out);
  if(!j||!Array.isArray(j.checks)){result.doctor={status:'UNKNOWN',exit:r.code};return}
  const checks=['config_source','profile_load','config_validation','tunnel_id','control_plane_api_key','control_plane_base_url','control_plane_endpoint','mcp_target','mcp_stdio_command','stdio_command','mcp_server_reachable','oauth_metadata','health_listener'];
  result.doctor={status:j.result==='ok'?'PASS':j.result==='fail'?'FAIL':'UNKNOWN',checks:j.checks.filter(c=>checks.includes(c.id)).map(c=>({id:c.id,status:enumVal(c.status,['PASS','FAIL','SKIP'])})),other_failed:j.checks.filter(c=>c.status==='FAIL'&&!checks.includes(c.id)).length};
}
function main(){for(const k of ['CONTROL_PLANE_TUNNEL_ID','CONTROL_PLANE_API_KEY','CNB_TOKEN','CONTROL_PLANE_HTTP_PROXY','TUNNEL_CLIENT_HTTP_PROXY','HTTPS_PROXY','HTTP_PROXY','NO_PROXY'])result.config[k]=Boolean(E[k]);if(nonce&&E.CONTROL_PLANE_TUNNEL_ID)result._tunnel_tag=crypto.createHmac('sha256',nonce).update(E.CONTROL_PLANE_TUNNEL_ID).digest('hex');
  result.config.expected_mcp_command=E.MCP_COMMAND==='/usr/local/bin/cnb-mcp.sh';result.config.quota_mib=numeric(E.CNB_GIT_WORKSPACE_QUOTA_MIB||'2048');result.config.idle_ttl_seconds=numeric(E.CNB_GIT_IDLE_TTL_SECONDS||'86400');
  for(const ep of ['/healthz','/readyz','/health/mcp','/health/control-plane','/health/response-delivery','/health/proxy','/health/dispatcher','/health/queue'])result.health[ep]=health(ep);
  doctor();
  if(network){const api=curl('https://api.cnb.cool/user',{auth:true,body:true});const apiJSON=parse(api.body);delete api.body;api.json_object=!!apiJSON&&typeof apiJSON==='object'&&!Array.isArray(apiJSON);result.network.cnb_api=api;result.network.cnb_direct=curl('https://api.cnb.cool/user',{head:true});result.network.openai_direct=curl('https://api.openai.com/v1/models',{head:true});const proxy=E.CONTROL_PLANE_HTTP_PROXY||E.TUNNEL_CLIENT_HTTP_PROXY||E.HTTPS_PROXY||E.https_proxy||E.HTTP_PROXY||E.http_proxy;if(proxy){result.network.proxy_source=E.CONTROL_PLANE_HTTP_PROXY?'control_plane':E.TUNNEL_CLIENT_HTTP_PROXY?'global':'environment_candidate';result.network.openai_proxy=curl('https://api.openai.com/v1/models',{head:true,proxy});}}
  scan();
}
try{main()}catch{result.scan.complete=false;result.probe_error=true}
process.stdout.write(JSON.stringify(result)+'\n');
