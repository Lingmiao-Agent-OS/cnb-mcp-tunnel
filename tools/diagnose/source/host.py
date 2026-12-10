#!/usr/bin/env python3
"""CNB MCP Tunnel read-only K3s diagnostic; Python 3.8+, kubectl. No third-party Python dependencies."""
import argparse, collections, datetime, json, os, re, secrets, shutil, subprocess, sys, threading, queue, time
from pathlib import Path

BASE_SHA = '758d4a9c9c137e2362bf4d3eb1d1576da3d4a867'
VERSION = '1.1'
NS = 'cnb-tunnel-chatgpt'
# Observed in successful GHCR publication job 147881291494, workflow run 48180225703.
BASE_DIGESTS = {
    'sha256:b3a6069bce2ef70670109aa392c99bb88a2fc6daf34d679bdc09acdc49b89fb0':'multiarch',
    'sha256:8ad40284bfd08aef87d1d5c0c89a8de7f922ad40cb7eb75779ebdca7ab01a8af':'amd64',
    'sha256:798ca8888fb93f13650aa5ee81a983f67bebfb76c6aa2972483ec1cba12e54e3':'arm64',
}
IMAGE_REPOSITORY = 'ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel'
IMAGE_REPOSITORIES = (IMAGE_REPOSITORY, 'ghcr.io/ripotala2024/cnb-mcp-tunnel')
CI_RUN = 48180225703
# POD_PROBE is embedded below when packaged.
POD_PROBE = None
EXPECTED = {'cnb_run','cnb_status','cnb_login','cnb_guide'} | {'cnb_git_'+x for x in ('clone','fetch','checkout','status','diff','read','write','apply_patch','commit','push','cleanup','list_workspaces','gc')}
MAX_OUTPUT=4*1024*1024
LOG_PATTERNS = {
    'image_pull':r'ImagePullBackOff|ErrImagePull|failed to pull image|manifest unknown',
    'oom_or_memory':r'OOMKilled|out of memory|heap out of memory',
    'disk_quota':r'no space left on device|disk quota exceeded|workspace disk budget reached|ephemeral.storage',
    'mcp_init':r'MCP message exceeds limit|CNB MCP proxy stopped|MCP startup probe failed|(?:mcp|stdio).{0,70}(?:initialize.{0,30}(?:failed|timeout)|broken pipe|unexpected EOF|exited|spawn failed)',
    'workspace_busy':r'Another Git operation is in progress|Too many pending tool lists',
    'workspace_missing':r'Unknown workspace ID|workspace.*not found',
    'cnb_auth':r'CNB authentication failed|CNB refused the operation|(?:api\.cnb\.cool|\bCNB\b).{0,100}\b(?:401|403)\b',
    'cnb_network':r'Unable to connect to CNB|(?:api\.cnb\.cool|\bCNB\b).{0,100}(?:timeout|reset|TLS|DNS|connect failed)',
    'proxy':r'proxyconnect|proxy authentication required|proxy.{0,50}\b407\b|CONNECT tunnel failed|proxy handshake',
    'openai_auth':r'(?:poll|control.plane|response.delivery|upload).{0,120}\b(?:401|403)\b',
    'openai_network':r'control-plane DNS resolution failed|(?:poll|control.plane|response.delivery|upload).{0,120}(?:timeout|connection reset|network_error|TLS|no such host|connection refused)',
    'openai_duplicate':r'(?:tunnel|poller).{0,120}(?:already running|already connected|another instance|duplicate|conflict)|(?:poll|control.plane).{0,120}\b409\b',
}
REASONS={'Running','Pending','Succeeded','Failed','Unknown','ContainerCreating','PodInitializing','ImagePullBackOff','ErrImagePull','InvalidImageName','CrashLoopBackOff','OOMKilled','Error','Completed','Evicted','ContainerCannotRun','CreateContainerConfigError','CreateContainerError','RunContainerError','Terminated','DeadlineExceeded','Unschedulable','FailedScheduling','FailedMount','FailedAttachVolume','Failed','BackOff','Unhealthy','Killing','FailedCreate','FailedToRetrieveImagePullSecret','Pulled','Pulling','Started','Created','NodeNotReady','DiskPressure','MemoryPressure','InsufficientMemory','InsufficientCPU','Preempting','FailedPostStartHook'}

def reason(x): return x if isinstance(x,str) and x in REASONS else 'other' if x else None

def call(argv, inp=None, timeout=20, cap=MAX_OUTPUT):
    """No shell; keep bounded stdout/stderr in memory, never write raw output."""
    try: p=subprocess.Popen(argv,stdin=subprocess.PIPE if inp is not None else subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    except OSError: return None,'command_unavailable'
    chunks=[bytearray(),bytearray()]; overflow=threading.Event()
    def read_stream(stream, dst):
        try:
            for block in iter(lambda:stream.read(16384),b''):
                if len(dst)+len(block)>cap:
                    overflow.set(); p.kill(); break
                dst.extend(block)
        except (OSError,ValueError): pass
    threads=[threading.Thread(target=read_stream,args=(s,d),daemon=True) for s,d in zip((p.stdout,p.stderr),chunks)]
    for t in threads:t.start()
    def feed():
        try:p.stdin.write(inp);p.stdin.close()
        except (OSError,ValueError):pass
    if inp is not None: threading.Thread(target=feed,daemon=True).start()
    try:p.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        p.kill();p.wait();return None,'timeout'
    for t in threads:t.join(2)
    if overflow.is_set() or any(t.is_alive() for t in threads):return None,'output_limit'
    if p.returncode:
        err=bytes(chunks[1]).lower()
        return None,'forbidden' if b'forbidden' in err or b'unauthorized' in err else 'not_found' if b'not found' in err else 'command_failed'
    return bytes(chunks[0]).decode('utf-8','replace'),None

def decode(raw):
    try:return json.loads(raw)
    except (TypeError,ValueError):return None

def quantity(v):
    # K8s memory quantities in bytes, not CPU; round up nonintegral values.
    if not isinstance(v,str):return None
    m=re.fullmatch(r'(\d+(?:\.\d+)?)([KMGTPE]i|[kKMGTPE]|m)?',v)
    if not m:return None
    u=m[2] or ''; multipliers={'':1,'m':.001,**{c:1000**i for i,c in enumerate('KMGTPE',1)},'k':1000,**{c+'i':1024**i for i,c in enumerate('KMGTPE',1)}}
    try:return int(float(m[1])*multipliers[u])
    except (ValueError,OverflowError):return None

def image_kind(img, iid):
    img=img if isinstance(img,str) else ''; iid=iid if isinstance(iid,str) else ''
    tag=re.search(r':sha-([0-9a-f]{40})$',img)
    repo_ok = any(img == repo or img.startswith((repo + ':', repo + '@')) for repo in IMAGE_REPOSITORIES)
    ref_digest=re.search(r'@(sha256:[a-f0-9]{64})$',img)
    runtime_digest=re.search(r'(sha256:[a-f0-9]{64})$',iid)
    ref_match=BASE_DIGESTS.get(ref_digest[1]) if ref_digest and repo_ok else None
    runtime_match=BASE_DIGESTS.get(runtime_digest[1]) if runtime_digest else None
    # A runtime imageID can be a config digest rather than manifest/index digest.
    # Absence of a match is not evidence of an outdated image.
    return {'reference':'digest' if ref_digest else 'baseline_sha' if tag and tag[1]==BASE_SHA else 'other_sha' if tag else 'floating_latest' if img.endswith(':latest') or ':' not in img.rsplit('/',1)[-1] else 'other_tag','image_id_present':bool(iid),'expected_repository':repo_ok,'requested_baseline_digest':ref_match,'runtime_baseline_digest':runtime_match,'runtime_digest_observed':bool(runtime_digest)}

def targets(pod):
    cs=pod.get('spec',{}).get('containers',[]); labels=pod.get('metadata',{}).get('labels',{})
    return [c for c in cs if c.get('name')=='cnb-mcp' or 'cnb-mcp-tunnel' in c.get('image','') or (labels.get('component')=='cnb-mcp' and len(cs)==1)]

def kubectl_prefix(a):return [a.kubectl]+(['--context',a.context] if a.context else [])+['-n',NS,'--request-timeout=20s']

def tally_logs(raw):
    counts=collections.Counter()
    for line in (raw or '').splitlines():
        for name,p in LOG_PATTERNS.items():
            if re.search(p,line,re.I):counts[name]+=1
    return dict(counts)

CG_SCRIPT='''for f in /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory/memory.usage_in_bytes /sys/fs/cgroup/memory/memory.limit_in_bytes /sys/fs/cgroup/memory/memory.max_usage_in_bytes /sys/fs/cgroup/memory/memory.failcnt; do if [ -r "$f" ]; then printf '%s=' "${f##*/}"; cat "$f"; fi; done
if [ -r /sys/fs/cgroup/memory.events ]; then while read -r k v; do case "$k" in oom|oom_kill|oom_group_kill|max|high) printf 'memory.events.%s=%s\\n' "$k" "$v";; esac; done < /sys/fs/cgroup/memory.events; fi'''

def cgroup(raw):
    values={}
    keys=('memory.current','memory.max','memory.peak','memory.usage_in_bytes','memory.limit_in_bytes','memory.max_usage_in_bytes','memory.failcnt','memory.events.oom','memory.events.oom_kill','memory.events.oom_group_kill','memory.events.max','memory.events.high')
    for line in (raw or '').splitlines():
        k,sep,v=line.partition('=')
        if sep and v.isdecimal() and len(v)<20 and k in keys:values[k]=int(v)
    return {'current':values.get('memory.current',values.get('memory.usage_in_bytes')),'limit':values.get('memory.max',values.get('memory.limit_in_bytes')),'peak':values.get('memory.peak',values.get('memory.max_usage_in_bytes')),'oom_events':values.get('memory.events.oom'),'oom_kills':values.get('memory.events.oom_kill'),'oom_group_kills':values.get('memory.events.oom_group_kill'),'max_events':values.get('memory.events.max'),'high_events':values.get('memory.events.high'),'v1_failcnt':values.get('memory.failcnt')}

def assess(row):
    checks={}; findings=[]
    def add(layer,status,code):checks.setdefault(layer,[]).append({'status':status,'code':code})
    state=row['container_state']; last=row['last_reason']; events=row['events']; logs=row['logs']; p=row.get('probe') or {}; h=p.get('health',{}); n=p.get('network',{}); cfg=p.get('config',{})
    if state in ('ImagePullBackOff','ErrImagePull','InvalidImageName') or any(events.get(k) for k in ('FailedToRetrieveImagePullSecret',)) or logs.get('image_pull'):add('image','FAIL','IMAGE_PULL_FAILURE')
    elif row['image']['image_id_present']:add('image','PASS','IMAGE_PRESENT')
    else:add('image','UNKNOWN','IMAGE_NOT_CONFIRMED')
    im=row['image']
    if im.get('runtime_baseline_digest'):add('image','PASS','RUNTIME_DIGEST_MATCHES_PUBLISHED_BASELINE')
    elif im.get('requested_baseline_digest') or (im['reference']=='baseline_sha' and im.get('expected_repository')):add('image','UNKNOWN','BASELINE_REQUESTED_RUNTIME_DIGEST_UNCONFIRMED')
    else:add('image','UNKNOWN','RUNTIME_BASELINE_NOT_CONFIRMED')
    if not (im.get('requested_baseline_digest') or (im['reference']=='baseline_sha' and im.get('expected_repository'))):add('image','WARN','IMAGE_SOURCE_NOT_PINNED_TO_BASELINE')
    if 'OOMKilled' in (state,last) or logs.get('oom_or_memory'):add('resources','FAIL','OOM_EVIDENCE')
    if state in ('Evicted','Unschedulable','Pending') or events.get('FailedScheduling') or events.get('FailedMount') or logs.get('disk_quota'):add('resources','WARN','SCHEDULING_STORAGE_EVIDENCE')
    if row['restarts']:add('resources','WARN','CONTAINER_RESTART_HISTORY')
    cg=row.get('cgroup',{}); lim=cg.get('limit') or row['memory_limit_bytes']; cur=cg.get('current');peak=cg.get('peak')
    if lim and cur is not None:
        add('resources','WARN' if cur/lim>=.8 else 'PASS','MEMORY_HIGH' if cur/lim>=.8 else 'MEMORY_SNAPSHOT_OK')
    else:add('resources','UNKNOWN','MEMORY_USAGE_UNAVAILABLE')
    if lim and peak is not None and peak/lim>=.9:add('resources','WARN','MEMORY_PEAK_NEAR_LIMIT')
    if (cg.get('oom_kills') or 0)>0 or (cg.get('oom_group_kills') or 0)>0:add('resources','FAIL','CGROUP_OOM_KILL_HISTORY')
    elif (cg.get('oom_events') or 0)>0:add('resources','WARN','CGROUP_OOM_EVENT_HISTORY')
    if (cg.get('max_events') or 0)>0 or (cg.get('v1_failcnt') or 0)>0:add('resources','WARN','CGROUP_MEMORY_LIMIT_HIT_HISTORY')
    scan=p.get('scan',{}); used=scan.get('volume_usage_bytes');quota=cfg.get('quota_mib')
    if isinstance(used,int) and isinstance(quota,int) and quota>0 and used>=quota*1024*1024:add('resources','WARN','WORKSPACE_VOLUME_AT_SOFT_BUDGET_SCALE')
    d=p.get('doctor',{});add('doctor',{'PASS':'PASS','FAIL':'FAIL'}.get(d.get('status'),'UNKNOWN'),'DOCTOR_'+d.get('status','NOT_RUN'))
    for k in ('CONTROL_PLANE_TUNNEL_ID','CONTROL_PLANE_API_KEY','CNB_TOKEN'):
        if k in cfg and not cfg[k]:add('doctor','FAIL','MISSING_'+k)
    for ep,code in [('/healthz','LIVENESS'),('/readyz','READINESS')]:
        v=h.get(ep,{}).get('http');add('tunnel', 'PASS' if v==200 else 'FAIL' if (v and v!=404) or h.get(ep,{}).get('error') in ('connect','timeout','reset_or_connect','empty_reply') else 'UNKNOWN',code+'_'+str(v or 'UNKNOWN'))
    m=h.get('/health/mcp',{}); cp=h.get('/health/control-plane',{}); rd=h.get('/health/response-delivery',{})
    if m.get('catalog_complete') and m.get('missing_expected'):add('mcp','FAIL','EXPECTED_TOOLS_MISSING')
    elif m.get('catalog_complete') and m.get('expected_seen')==len(EXPECTED) and (m.get('initialize') or m.get('server_discover')):add('mcp','PASS','SAME_CHILD_DISCOVERY_OBSERVED')
    else:add('mcp','UNKNOWN','LIVE_DISCOVERY_NOT_PROVEN')
    if logs.get('mcp_init'):add('mcp','WARN','RECENT_MCP_ERROR_LOGS')
    if logs.get('workspace_busy'):add('mcp','WARN','WORKSPACE_BUSY_LOGS')
    if logs.get('workspace_missing'):add('workspace','WARN','WORKSPACE_ID_MISSING_LOGS')
    api=n.get('cnb_api',{}); http=api.get('http');err=api.get('error')
    if http==200 and not err and api.get('json_object'):add('cnb_api','PASS','CNB_USER_GET_OK')
    elif http==200:add('cnb_api','UNKNOWN','CNB_UNEXPECTED_RESPONSE')
    elif http==401:add('cnb_api','FAIL','CNB_AUTH_401')
    elif http==403:add('cnb_api','WARN','CNB_SCOPE_OR_POLICY_403')
    elif http==429 or (http and http>=500):add('cnb_api','WARN','CNB_HTTP_'+str(http))
    elif err:add('cnb_api','UNKNOWN' if err=='missing_or_invalid_token' else 'FAIL','CNB_PROBE_'+err.upper())
    else:add('cnb_api','UNKNOWN','CNB_API_NOT_VERIFIED')
    if logs.get('cnb_auth') or logs.get('cnb_network'):add('cnb_api','WARN','CNB_ERROR_LOGS')
    direct=n.get('openai_direct',{});proxy=n.get('openai_proxy',{})
    def reached(x):return bool(x.get('http') and not x.get('error'))
    if direct:
        # Direct egress is not required if the configured control-plane proxy works.
        dedicated_proxy_ok=reached(proxy) and proxy.get('connect')==200 and n.get('proxy_source')=='control_plane'
        add('openai_network','PASS' if reached(direct) else 'WARN' if dedicated_proxy_ok else 'FAIL','DIRECT_HTTP_REACHED' if reached(direct) else 'DIRECT_'+(direct.get('error') or 'FAILED').upper())
    else:add('openai_network','UNKNOWN','DIRECT_NOT_PROBED')
    if proxy:
        if proxy.get('connect')==407 or proxy.get('http')==407:add('proxy','FAIL','PROXY_AUTH_407')
        elif reached(proxy) and proxy.get('connect')==200:add('proxy','PASS','CONNECT_AND_HTTPS_REACHED')
        else:add('proxy','FAIL','PROXY_'+(proxy.get('error') or 'CONNECT_NOT_PROVEN').upper())
        if reached(proxy) and not reached(direct):add('openai_network','WARN','PROXY_PATH_WORKS_DIRECT_FAILS')
    elif cfg.get('CONTROL_PLANE_HTTP_PROXY') or cfg.get('TUNNEL_CLIENT_HTTP_PROXY'):add('proxy','UNKNOWN','CONFIGURED_PROXY_NOT_PROBED')
    else:add('proxy','UNKNOWN','NO_EXPLICIT_PROXY_TEST')
    if logs.get('proxy'):add('proxy','WARN','PROXY_ERROR_LOGS')
    if cp.get('http_status') in (401,403) and cp.get('consecutive_failures',0)>0:add('tunnel','FAIL','CONTROL_PLANE_AUTH_OR_USE_PERMISSION')
    elif cp.get('consecutive_failures',0)>0:add('tunnel','FAIL','CONTROL_PLANE_CONSECUTIVE_FAILURES')
    elif cp.get('status')=='ok' and cp.get('last_success_observed'):add('tunnel','PASS','POLL_SUCCESS_OBSERVED')
    else:add('tunnel','UNKNOWN','POLL_SUCCESS_NOT_PROVEN')
    if rd.get('status')=='degraded' or rd.get('state')=='failed':add('tunnel','WARN','RESPONSE_DELIVERY_DEGRADED')
    if logs.get('openai_auth') or logs.get('openai_network') or logs.get('openai_duplicate'):add('tunnel','WARN','RECENT_CONTROL_PLANE_ERROR_LOGS')
    ws=p.get('workspaces',[]);risks=collections.Counter(w['risk'] for w in ws)
    if risks['DIRTY'] or risks['REMOTE_NOT_CONFIRMED']:add('workspace','FAIL','LOCAL_WORK_AT_RISK')
    if not scan.get('complete') or risks['UNVERIFIED']:add('workspace','UNKNOWN','WORKSPACE_SCAN_OR_REMOTE_INCOMPLETE')
    if scan.get('complete') and all(w['risk']=='REMOTE_SAVED_SNAPSHOT' for w in ws):add('workspace','PASS','NO_UNSAVED_WORK_OBSERVED_AT_SNAPSHOT')
    # Always prohibit automatic restart, even after a clean snapshot (race, in-flight edits, missing registrations).
    row['restart_gate']='BLOCK' if risks['DIRTY'] or risks['REMOTE_NOT_CONFIRMED'] else 'UNKNOWN_BLOCK' if not scan.get('complete') or risks['UNVERIFIED'] else 'MANUAL_QUIESCENCE_AND_RECHECK_REQUIRED'
    row['risk_counts']=dict(risks);row['checks']=checks
    return row

def inspect_cluster(a):
    prefix=kubectl_prefix(a); report={'schema':1,'source_sha':BASE_SHA,'tool_version':VERSION,'baseline_ci_run':CI_RUN,'namespace':NS,'mode':'cluster_read_only','time_utc':datetime.datetime.now(datetime.timezone.utc).isoformat(),'network_probes':not a.no_network,'remote_verify':a.verify_remote,'pods':[],'deployments':[],'warnings':[],'collection':{}}
    def get(args,timeout=25):return call(prefix+args,timeout=timeout)
    def get_json(args,key):
        raw,e=get(args); obj=decode(raw);report['collection'][key]=e or ('ok' if isinstance(obj,dict) else 'invalid_json');return obj if isinstance(obj,dict) else {}
    pods=get_json(['get','pods','-o','json'],'pods');deps=get_json(['get','deployments','-o','json'],'deployments');ev=get_json(['get','events','-o','json'],'events')
    events=collections.defaultdict(collections.Counter)
    for e in ev.get('items',[]):
        obj=e.get('involvedObject',e.get('regarding',{}));r=reason(e.get('reason'))
        if obj.get('uid') and r:events[obj['uid']][r]+=1
    for d in deps.get('items',[]):
        spec=d.get('spec',{});template=spec.get('template',{});fake={'metadata':template.get('metadata',{}),'spec':template.get('spec',{})}
        if not targets(fake):continue
        desired=spec.get('replicas',1);strategy=spec.get('strategy',{}).get('type');ready=d.get('status',{}).get('readyReplicas',0)
        report['deployments'].append({'instance':len(report['deployments'])+1,'replicas':desired,'ready_replicas':ready,'strategy':'Recreate' if strategy=='Recreate' else 'RollingUpdate' if strategy=='RollingUpdate' else 'unknown','duplicate_risk':desired>1 or strategy!='Recreate'})
    nonce=secrets.token_hex(32);tags=collections.Counter()
    for pod in pods.get('items',[]):
        meta=pod.get('metadata',{});name=meta.get('name');uid=meta.get('uid');status=pod.get('status',{});csmap={c.get('name'):c for c in status.get('containerStatuses',[])}
        for c in targets(pod):
            cn=c.get('name');
            if not name or not cn:continue
            if len(report['pods'])>=a.max_pods:report['warnings'].append('POD_LIMIT_REACHED');break
            cs=csmap.get(cn,{});st=cs.get('state',{});last=cs.get('lastState',{}).get('terminated',{});rs=cs.get('restartCount',0)
            state='Running' if 'running' in st else reason(st.get('waiting',{}).get('reason') or st.get('terminated',{}).get('reason') or status.get('reason') or status.get('phase')) or 'Unknown'
            if status.get('reason')=='Evicted':state='Evicted'
            mount=next((m for m in c.get('volumeMounts',[]) if m.get('mountPath')=='/git-workspaces'),{});vol=next((v for v in pod.get('spec',{}).get('volumes',[]) if v.get('name')==mount.get('name')),{});storage='emptyDir' if 'emptyDir' in vol else 'PVC' if 'persistentVolumeClaim' in vol else 'unknown_or_container_fs'
            row={'instance':len(report['pods'])+1,'container_state':state,'last_reason':reason(last.get('reason')),'restarts':rs,'ready':cs.get('ready',False),'terminating':bool(meta.get('deletionTimestamp')),'image':image_kind(c.get('image'),cs.get('imageID')),'memory_limit_bytes':quantity(c.get('resources',{}).get('limits',{}).get('memory')),'ephemeral_limit_bytes':quantity(c.get('resources',{}).get('limits',{}).get('ephemeral-storage')),'workspace_storage':storage,'events':dict(events[uid]),'logs':{},'log_collection':{}}
            # Locally show the mapping only if explicitly requested; never embed in the report.
            if a.local_names:print(f"instance-{row['instance']}: {name}/{cn}",file=sys.stderr)
            for previous in ([False,True] if rs else [False]):
                raw,e=get(['logs',name,'-c',cn,'--since=2h','--tail=300','--limit-bytes=262144']+(['--previous'] if previous else []));row['log_collection']['previous' if previous else 'current']=e or 'ok';row['logs']=dict(collections.Counter(row['logs'])+collections.Counter(tally_logs(raw)))
            if state=='Running' and not a.no_exec and not row['terminating']:
                raw,e=get(['exec',name,'-c',cn,'--','sh','-c',CG_SCRIPT]);cg=cgroup(raw);row['cgroup']=cg
                limit=min([x for x in [cg['limit'],row['memory_limit_bytes']] if x and x<2**60],default=None);current=cg['current']; headroom=limit-current if limit is not None and current is not None else None
                if limit is not None and (current is None or headroom<64*1024*1024):row['probe_skip']='LOW_OR_UNKNOWN_MEMORY_HEADROOM'
                elif limit is None:row['probe_skip']='MEMORY_HEADROOM_UNAVAILABLE'
                else:
                    # Only exec already-running pod; read-only command; no additional MCP or Tunnel.
                    argv=['exec','-i',name,'-c',cn,'--','node','-','nonce='+nonce]+([] if a.no_network else ['network'])+(['verify'] if a.verify_remote else [])
                    # kubectl request timeout for upgraded streams may vary; bound locally too.
                    execprefix=[x for x in prefix if not x.startswith('--request-timeout=')]+['--request-timeout=95s']
                    raw,e=call(execprefix+argv,inp=POD_PROBE.encode(),timeout=95,cap=512*1024);p=decode(raw)
                    if e or not isinstance(p,dict) or p.get('schema')!=1:row['probe_skip']=e or 'INVALID_PROBE_RESULT'
                    else:
                        tag=p.pop('_tunnel_tag',None)
                        if isinstance(tag,str) and re.fullmatch('[a-f0-9]{64}',tag):tags[tag]+=1
                        row['probe']=p
            else:row['probe_skip']='EXEC_DISABLED' if a.no_exec else 'CONTAINER_NOT_RUNNING'
            report['pods'].append(assess(row))
    report['duplicate_tunnel_id_groups']=sum(v>1 for v in tags.values());report['duplicate_detection_coverage']=sum(tags.values())
    if report['duplicate_tunnel_id_groups']:report['warnings'].append('DUPLICATE_TUNNEL_ID_IN_OBSERVED_CONTAINERS')
    if any(d['duplicate_risk'] for d in report['deployments']):report['warnings'].append('DEPLOYMENT_REPLICA_OR_STRATEGY_RISK')
    if any(d['replicas']==0 for d in report['deployments']):report['warnings'].append('DEPLOYMENT_SCALED_TO_ZERO')
    if any(d['ready_replicas']<d['replicas'] for d in report['deployments']):report['warnings'].append('DEPLOYMENT_READY_REPLICAS_BELOW_DESIRED')
    if not report['pods']:report['warnings'].append('NO_MATCHED_PODS_OR_LIST_FAILED')
    report['restart_gate']='BLOCK' if any(p['restart_gate']=='BLOCK' for p in report['pods']) else 'UNKNOWN_BLOCK' if not report['pods'] or any(p['restart_gate']=='UNKNOWN_BLOCK' for p in report['pods']) or report['warnings'] or any(v!='ok' for v in report['collection'].values()) else 'MANUAL_QUIESCENCE_AND_RECHECK_REQUIRED'
    return report

# Standalone smoke: local Docker only, already-present image, no network, fake CNB token, no tunnel entrypoint.
def smoke(image, memory):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/:@-]{0,300}',image):return {'status':'UNKNOWN','reason':'INVALID_IMAGE'}
    r,e=call(['docker','image','inspect',image],timeout=10)
    if e:return {'status':'UNKNOWN','reason':'LOCAL_IMAGE_UNAVAILABLE'}
    argv=['docker','run','--rm','--pull=never','--network','none','--memory',f'{memory}m','--memory-swap',f'{memory}m','--entrypoint','/usr/local/bin/cnb-mcp.sh','-e','CNB_TOKEN=offline-smoke-test','-i',image]
    return smoke_stdio(argv,memory)

def smoke_stdio(argv,memory=None):
    try:p=subprocess.Popen(argv,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    except OSError:return {'status':'UNKNOWN','reason':'COMMAND_UNAVAILABLE'}
    q=queue.Queue(maxsize=128);stop=threading.Event()
    def reader():
        try:
            while not stop.is_set():
                line=p.stdout.readline(2*1024*1024+1)
                if not line or len(line)>2*1024*1024:q.put(None,timeout=1);return
                q.put(line,timeout=1)
        except (OSError,queue.Full):pass
    reader_thread=threading.Thread(target=reader,daemon=True);reader_thread.start();stage='initialize'
    def send(obj):p.stdin.write((json.dumps({'jsonrpc':'2.0',**obj})+'\n').encode());p.stdin.flush()
    def receive(i):
        end=time.monotonic()+20
        while time.monotonic()<end:
            try:line=q.get(timeout=max(.01,end-time.monotonic()))
            except queue.Empty:raise RuntimeError('TIMEOUT')
            if line is None:raise RuntimeError('STDOUT_CLOSED')
            j=decode(line)
            if not isinstance(j,dict) or j.get('id')!=i:continue
            if 'error' in j or not isinstance(j.get('result'),dict):raise RuntimeError('JSONRPC_ERROR')
            return j['result']
        raise RuntimeError('TIMEOUT')
    try:
        send({'id':1,'method':'initialize','params':{'protocolVersion':'2024-11-05','capabilities':{},'clientInfo':{'name':'offline-ci','version':'1.0'}}});init=receive(1)
        if not init.get('protocolVersion'):raise RuntimeError('BAD_INITIALIZE')
        send({'method':'notifications/initialized'});stage='tools/list';names=set();cursor=None;seen=set()
        for i in range(2,12):
            send({'id':i,'method':'tools/list','params':{'cursor':cursor} if cursor else {}});res=receive(i)
            if not isinstance(res.get('tools'),list):raise RuntimeError('BAD_CATALOG')
            names.update(x.get('name') for x in res['tools'] if isinstance(x,dict) and isinstance(x.get('name'),str));cursor=res.get('nextCursor')
            if not cursor:break
            if not isinstance(cursor,str) or cursor in seen:raise RuntimeError('BAD_PAGINATION')
            seen.add(cursor)
        else:raise RuntimeError('CATALOG_PAGE_LIMIT')
        missing=sorted(EXPECTED-names);return {'status':'FAIL' if missing else 'PASS','stage':stage,'expected_seen':len(EXPECTED&names),'missing_expected':missing,'memory_mib':memory}
    except (RuntimeError,OSError,ValueError) as e:return {'status':'FAIL','stage':stage,'reason':str(e) if isinstance(e,RuntimeError) else 'IO_ERROR','memory_mib':memory}
    finally:
        stop.set()
        try:p.stdin.close()
        except OSError:pass
        try:p.wait(timeout=5)
        except subprocess.TimeoutExpired:p.kill();p.wait()
        reader_thread.join(2)
        p.stdout.close()

def write_report(report,output):
    # No overwrite; report created with private permissions. No raw inputs are serialized.
    fd=os.open(output,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w',encoding='utf-8') as f:json.dump(report,f,ensure_ascii=False,indent=2);f.write('\n')

def main():
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('--kubectl',default='kubectl');ap.add_argument('--context');ap.add_argument('--no-exec',action='store_true',help='Kubernetes GET/logs only, no container exec');ap.add_argument('--no-network',action='store_true',help='skip external network probes');ap.add_argument('--verify-remote',action='store_true',help='read live CNB Git refs, max 3 per container');ap.add_argument('--max-pods',type=int,default=20);ap.add_argument('--local-names',action='store_true',help='show pod/container mapping to local stderr only');ap.add_argument('--output',help='new JSON report path (no overwrite)');ap.add_argument('--smoke-image',help='only run isolated local Docker smoke on already-present image; never touch K3s');ap.add_argument('--smoke-memory',type=int,choices=[128,256,512],default=256);a=ap.parse_args()
    if a.verify_remote and (a.no_network or a.no_exec):ap.error('--verify-remote requires exec and network')
    if not 1<=a.max_pods<=100:ap.error('--max-pods must be 1..100')
    output=a.output or 'cnb-diagnosis-'+datetime.datetime.now().strftime('%Y%m%d-%H%M%S')+'-'+secrets.token_hex(3)+'.json'
    if os.path.lexists(output):ap.error('output already exists')
    if a.smoke_image:report={'schema':1,'source_sha':BASE_SHA,'tool_version':VERSION,'baseline_ci_run':CI_RUN,'mode':'local_isolated_smoke','smoke':smoke(a.smoke_image,a.smoke_memory)}
    else:report=inspect_cluster(a)
    try:write_report(report,output)
    except OSError:print('Report could not be created (existing file or permission error).',file=sys.stderr);return 3
    print('Report:',output)
    if a.smoke_image:print('SMOKE:',report['smoke']['status']);return 0 if report['smoke']['status']=='PASS' else 2
    for p in report['pods']:
        summary=' | '.join(k+':'+('FAIL' if any(x['status']=='FAIL' for x in v) else 'WARN' if any(x['status']=='WARN' for x in v) else 'UNKNOWN' if any(x['status']=='UNKNOWN' for x in v) else 'PASS') for k,v in p['checks'].items());print('instance-%d %s | %s'%(p['instance'],p['restart_gate'],summary))
    print('RESTART GATE:',report['restart_gate']);print('No restart or remediation was performed.')
    return 2 if report['restart_gate']!='MANUAL_QUIESCENCE_AND_RECHECK_REQUIRED' or any(x['status']=='FAIL' for p in report['pods'] for layer in p['checks'].values() for x in layer) else 0

if __name__=='__main__':sys.exit(main())
