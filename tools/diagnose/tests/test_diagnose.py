#!/usr/bin/env python3
"""Offline regression tests: real local Git, fake network / kubectl / MCP stdio."""
import importlib.util, json, os, pathlib, subprocess, sys, tempfile, unittest, uuid, shutil, hashlib
P=pathlib.Path(__file__).resolve().parent
SCRIPT=P.parent/'cnb-tunnel-diagnose.py' if (P.parent/'cnb-tunnel-diagnose.py').exists() else P/'cnb-tunnel-diagnose.py'
spec=importlib.util.spec_from_file_location('diagnose',SCRIPT);d=importlib.util.module_from_spec(spec);spec.loader.exec_module(d)
SECRET='synthetic_SECRET_DO_NOT_REPORT_1234'; URL='https://cnb.cool/private-team/private-repo.git'
GIT=shutil.which('git'); NODE=shutil.which('node'); PY=sys.executable

def exe(p,s):p.write_text(s);p.chmod(0o755);return p

def git(p,*args):return subprocess.check_output([GIT,'-C',str(p),*args],stderr=subprocess.DEVNULL).decode().strip()

def tree_digest(root):
    return {str(p.relative_to(root)):(p.stat().st_mtime_ns,hashlib.sha256(p.read_bytes()).hexdigest()) for p in root.rglob('*') if p.is_file()}

CURL='''import sys,json
url=sys.argv[-1]; cfg=sys.stdin.read()
if url.startswith('http://127.0.0.1:8080'):
 e=url.split('8080')[1]; body={'status':'ok','state':'discovered','details':{}}
 if e=='/health/mcp':body['details']={'initialize':{'ok':True},'tools_list':{'complete':True,'tool_names':NAMES},'secret':SECRET}
 if e=='/health/control-plane':body={'status':'degraded','state':'backoff','details':{'consecutive_failures':2,'http_status':403,'failure_category':'http_error','private_message':SECRET}}
 if e=='/health/proxy':body={'status':'degraded','state':'failed','details':{'secret':SECRET}}
 print(json.dumps(body)+'\\n200 000',end='')
elif 'api.cnb.cool' in url:
 print(json.dumps({'name':SECRET,'email':SECRET})+'\\n200 000',end='')
elif 'proxy =' in cfg:
 print('\\n000 407',end='');sys.exit(56)
else:
 print('\\n000 000',end='');sys.exit(56)
'''
class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.tmp.name);self.base=self.root/'workspaces';self.base.mkdir();self.service=self.base/'cnb-git-ABC123';self.service.mkdir();(self.service/'home').mkdir();self.bin=self.root/'bin';self.bin.mkdir()
        exe(self.bin/'curl',f'#!{PY}\nNAMES={sorted(d.EXPECTED)!r}\nSECRET={SECRET!r}\n'+CURL)
        exe(self.bin/'cnb',f'#!{PY}\nprint("cnb version 1.25.3")\n')
        self.remote_map=self.root/'remote.txt';self.remote_map.write_text('')
        exe(self.bin/'git',f'''#!{PY}\nimport os,sys\nif 'ls-remote' in sys.argv:\n print(open({str(self.remote_map)!r}).read(),end='')\nelse:os.execv({GIT!r},[{GIT!r}]+sys.argv[1:])\n''')
        self.env={**os.environ,'PATH':str(self.bin)+':'+os.environ['PATH'],'CNB_GIT_WORKSPACE_ROOT':str(self.base),'CONTROL_PLANE_TUNNEL_ID':'tunnel_'+SECRET,'CONTROL_PLANE_API_KEY':SECRET,'CNB_TOKEN':SECRET,'CONTROL_PLANE_HTTP_PROXY':'http://user:'+SECRET+'@proxy.invalid:1234','MCP_COMMAND':'/usr/local/bin/cnb-mcp.sh'}
    def tearDown(self):self.tmp.cleanup()
    def repo(self,kind):
        p=self.service/str(uuid.uuid4());p.mkdir();git(p,'init','-q','--initial-branch=mcp/work');git(p,'remote','add','origin',URL);(p/'tracked').write_text('base');(p/'.gitignore').write_text('ignored\n');git(p,'add','tracked','.gitignore');git(p,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','init');sha=git(p,'rev-parse','HEAD')
        if kind=='dirty':(p/'tracked').write_text('modified '+SECRET)
        if kind=='ignored':(p/'ignored').write_text(SECRET)
        if kind=='untracked':(p/'local').write_text(SECRET)
        if kind=='detached':git(p,'checkout','--detach',sha)
        if kind=='hidden':git(p,'update-index','--assume-unchanged','tracked')
        if kind=='otherbranch':git(p,'branch','mcp/other')
        return p,sha
    def probe(self,*flags):
        # Node runs same embedded JS with fake curl/git remote. It does not access real network.
        x=subprocess.run([NODE,'-','nonce='+'a'*64,*flags],input=d.POD_PROBE,text=True,env=self.env,capture_output=True,timeout=120,check=True)
        self.assertNotIn(SECRET,x.stdout);self.assertNotIn('private-team',x.stdout);self.assertNotIn('tracked',x.stdout.replace('untracked',''))
        return json.loads(x.stdout)
    def test_dirty_ignored_untracked_and_read_only(self):
        for k in ('dirty','ignored','untracked','clean'):self.repo(k)
        before=tree_digest(self.base);r=self.probe();after=tree_digest(self.base)
        self.assertEqual(before,after);self.assertTrue(r['scan']['complete']);self.assertEqual(sum(w['risk']=='DIRTY' for w in r['workspaces']),3);self.assertEqual(sum(w['risk']=='UNVERIFIED' for w in r['workspaces']),1)
    def test_live_ref_exact_and_all_local_branches(self):
        p,sha=self.repo('otherbranch');self.remote_map.write_text(sha+'\trefs/heads/mcp/work\n');before=tree_digest(self.base)
        r=self.probe('network','verify');self.assertEqual(r['workspaces'][0]['risk'],'REMOTE_NOT_CONFIRMED');self.assertEqual(tree_digest(self.base),before)
        self.remote_map.write_text(sha+'\trefs/heads/mcp/work\n'+sha+'\trefs/heads/mcp/other\n');r=self.probe('network','verify');self.assertEqual(r['workspaces'][0]['risk'],'REMOTE_SAVED_SNAPSHOT');self.assertEqual(tree_digest(self.base),before)
    def test_detached_head_requires_advertised_tip(self):
        p,sha=self.repo('detached');self.remote_map.write_text(sha+'\trefs/heads/mcp/work\n');r=self.probe('network','verify');self.assertEqual(r['workspaces'][0]['risk'],'REMOTE_SAVED_SNAPSHOT');self.assertTrue(r['workspaces'][0]['detached'])
    def test_hidden_index_flag_blocks(self):
        self.repo('hidden');r=self.probe();self.assertEqual(r['workspaces'][0]['risk'],'UNVERIFIED');self.assertEqual(r['workspaces'][0]['reason'],'hidden_index_flags')
    def test_nonstandard_git_config_blocks(self):
        p,_=self.repo('clean');git(p,'config','core.fsmonitor','/should/not/execute');r=self.probe();self.assertEqual(r['workspaces'][0]['reason'],'nonstandard_or_busy_git_config')
    def test_mcp_and_proxy_redaction(self):
        r=self.probe('network');self.assertEqual(r['health']['/health/mcp']['expected_seen'],17);self.assertEqual(r['health']['/health/control-plane']['http_status'],403);self.assertEqual(r['network']['openai_proxy']['connect'],407);self.assertTrue(r['network']['cnb_api']['json_object']);self.assertFalse(r['network']['openai_direct']['http'])
    def test_unknown_layout_blocks(self):
        (self.service/'not-a-workspace').mkdir();r=self.probe();self.assertFalse(r['scan']['complete'])

class HostTests(unittest.TestCase):
    def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.tmp.name)
    def tearDown(self):self.tmp.cleanup()
    def test_full_cli_fixture(self):
        p=self.root/'kubectl';log=self.root/'argv.jsonl';report=self.root/'report.json'
        # Full host command sequence, including a running pod with dirty workspace and image failure pod.
        probe={'schema':1,'_tunnel_tag':'a'*64,'config':{'CONTROL_PLANE_TUNNEL_ID':True,'CONTROL_PLANE_API_KEY':True,'CNB_TOKEN':True},'health':{'/healthz':{'http':200},'/readyz':{'http':200},'/health/mcp':{'http':200,'catalog_complete':False},'/health/control-plane':{'http':200,'http_status':403,'consecutive_failures':2}},'doctor':{'status':'PASS'},'workspaces':[{'number':1,'risk':'DIRTY','dirty':True}], 'scan':{'complete':True,'seen':1},'network':{'cnb_api':{'http':403},'openai_direct':{'http':0,'error':'reset_or_connect'},'openai_proxy':{'http':0,'connect':407,'error':'reset_or_connect'}}}
        fakepod=lambda i,run:{'metadata':{'name':f'private-pod-{i}','uid':str(i),'labels':{'component':'cnb-mcp'}},'spec':{'containers':[{'name':'cnb-mcp','image':'ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel:latest','env':[{'name':'CNB_TOKEN','value':SECRET}], 'resources':{'limits':{'memory':'256Mi'}}}]},'status':{'phase':'Running' if run else 'Pending','containerStatuses':[{'name':'cnb-mcp','ready':run,'imageID':'sha256:PRIVATE','restartCount':1 if run else 0,'lastState':{'terminated':{'reason':'OOMKilled'}} if run else {},'state':{'running':{}} if run else {'waiting':{'reason':'ImagePullBackOff'}}}]}}
        pods={'items':[fakepod(1,True),fakepod(2,False),fakepod(3,True)]};dep={'items':[{'spec':{'replicas':2,'strategy':{'type':'RollingUpdate'},'template':{'spec':pods['items'][0]['spec']}},'status':{'readyReplicas':1}}]}
        exe(p,f'''#!{PY}\nimport json,sys\na=sys.argv[1:];open({str(log)!r},'a').write(json.dumps(a)+'\\n')\nif 'get' in a:\n k=a[a.index('get')+1];print(json.dumps({{'pods':{pods!r},'deployments':{dep!r},'events':{{'items':[]}}}}[k]))\nelif 'logs' in a:print('control plane poll HTTP 403 {SECRET}');print('CNB MCP proxy stopped {SECRET}')\nelif 'exec' in a and 'node' in a:sys.stdin.read();print(json.dumps({probe!r}))\nelif 'exec' in a and 'sh' in a:print('memory.current=60000000\\nmemory.max=268435456\\nmemory.peak=250000000')\nelse:sys.exit(23)\n''')
        x=subprocess.run([PY,str(SCRIPT),'--kubectl',str(p),'--output',str(report)],capture_output=True,text=True,timeout=120)
        self.assertEqual(x.returncode,2,x.stderr);raw=report.read_text();r=json.loads(raw);self.assertNotIn(SECRET,raw);self.assertNotIn('private-pod',raw);self.assertNotIn('PRIVATE',raw);self.assertEqual(r['duplicate_tunnel_id_groups'],1);self.assertEqual(r['restart_gate'],'BLOCK');self.assertEqual(r['pods'][1]['checks']['image'][0]['code'],'IMAGE_PULL_FAILURE');self.assertEqual(r['pods'][0]['checks']['proxy'][0]['code'],'PROXY_AUTH_407');self.assertEqual(r['pods'][0]['checks']['mcp'][0]['status'],'UNKNOWN');self.assertEqual(r['pods'][0]['checks']['resources'][0]['code'],'OOM_EVIDENCE')
        cmds=[json.loads(l) for l in log.read_text().splitlines()];self.assertTrue(all(any(k in c for k in ('get','logs','exec')) and not any(k in c for k in ('apply','delete','patch','rollout','scale','run','create')) for c in cmds));self.assertFalse(any('secrets' in c for c in cmds));self.assertEqual(report.stat().st_mode&0o777,0o600)
        if os.environ.get('SAMPLE_REPORT'):pathlib.Path(os.environ['SAMPLE_REPORT']).write_text(json.dumps({**r,'mode':'OFFLINE_SYNTHETIC_FIXTURE_NOT_PRODUCTION'},ensure_ascii=False,indent=2)+'\n')
        old=report.read_bytes();y=subprocess.run([PY,str(SCRIPT),'--kubectl',str(p),'--output',str(report)],capture_output=True);self.assertEqual(y.returncode,2);self.assertEqual(report.read_bytes(),old)
    def test_no_exec_and_forbidden(self):
        p=exe(self.root/'kubectl',f'#!{PY}\nimport sys\nprint("Forbidden {SECRET}",file=sys.stderr);sys.exit(1)\n');out=self.root/'no-access.json'
        x=subprocess.run([PY,str(SCRIPT),'--kubectl',str(p),'--no-exec','--output',str(out)],capture_output=True);self.assertEqual(x.returncode,2);r=json.loads(out.read_text());self.assertEqual(r['restart_gate'],'UNKNOWN_BLOCK');self.assertEqual(r['collection']['pods'],'forbidden');self.assertNotIn(SECRET,out.read_text())
    def test_smoke_protocol_and_pagination(self):
        s=self.root/'mcp.py';names=sorted(d.EXPECTED);s.write_text(f'''import json,sys\nnames={names!r}\nfor line in sys.stdin:\n r=json.loads(line);m=r['method'];i=r.get('id')\n if m=='initialize':v={{'protocolVersion':'2024-11-05'}}\n elif m=='tools/list':v={{'tools':[{{'name':n}} for n in (names[8:] if r['params'].get('cursor') else names[:8])]}};v.update({{}} if r['params'].get('cursor') else {{'nextCursor':'page2'}})\n else:continue\n print(json.dumps({{'jsonrpc':'2.0','id':i,'result':v}}),flush=True)\n''');r=d.smoke_stdio([PY,str(s)]);self.assertEqual(r['status'],'PASS');self.assertEqual(r['expected_seen'],17)
    def test_smoke_missing_tools(self):
        s=self.root/'mcp.py';s.write_text('import sys,json\nfor line in sys.stdin:\n r=json.loads(line)\n if "id" in r:print(json.dumps({"id":r["id"],"result":{"protocolVersion":"2024-11-05"} if r["method"]=="initialize" else {"tools":[]}}),flush=True)\n');r=d.smoke_stdio([PY,str(s)]);self.assertEqual(r['status'],'FAIL');self.assertEqual(len(r['missing_expected']),17)
    def test_memory_quantity(self):self.assertEqual(d.quantity('128Mi'),134217728);self.assertEqual(d.quantity('3Gi'),3221225472)

class EvidenceTests(unittest.TestCase):
    def row(self, network=None, cg=None):
        return {'container_state':'Running','last_reason':None,'events':{},'logs':{},'image':d.image_kind(d.IMAGE_REPOSITORY+':latest','sha256:'+'a'*64),'restarts':0,'memory_limit_bytes':268435456,'cgroup':cg or {},'probe':{'network':network or {},'scan':{'complete':True},'workspaces':[]}}
    def test_published_image_digest(self):
        for digest,kind in d.BASE_DIGESTS.items():
            with self.subTest(kind=kind):
                im=d.image_kind(d.IMAGE_REPOSITORY+':latest','docker-pullable://'+d.IMAGE_REPOSITORY+'@'+digest)
                self.assertEqual(im['runtime_baseline_digest'],kind)
                row=self.row();row['image']=im
                self.assertIn({'status':'PASS','code':'RUNTIME_DIGEST_MATCHES_PUBLISHED_BASELINE'},d.assess(row)['checks']['image'])
        im=d.image_kind(d.IMAGE_REPOSITORY+':sha-'+d.BASE_SHA,'sha256:'+'a'*64)
        self.assertIsNone(im['runtime_baseline_digest'])
        row=self.row();row['image']=im
        self.assertIn({'status':'UNKNOWN','code':'BASELINE_REQUESTED_RUNTIME_DIGEST_UNCONFIRMED'},d.assess(row)['checks']['image'])
        self.assertFalse(d.image_kind('other.example/repo:sha-'+d.BASE_SHA,'')['expected_repository'])
    def test_cgroup_oom_and_limits(self):
        cg=d.cgroup('memory.current=10000000\nmemory.max=268435456\nmemory.peak=260000000\nmemory.events.oom=2\nmemory.events.oom_kill=1\nmemory.events.max=8\n')
        self.assertEqual(cg['oom_kills'],1)
        checks=d.assess(self.row(cg=cg))['checks']['resources']
        self.assertIn({'status':'FAIL','code':'CGROUP_OOM_KILL_HISTORY'},checks)
        self.assertIn({'status':'WARN','code':'CGROUP_MEMORY_LIMIT_HIT_HISTORY'},checks)
        cg=d.cgroup('memory.failcnt=5\nmemory.limit_in_bytes=268435456\n')
        self.assertEqual(cg['v1_failcnt'],5)
        self.assertNotIn('CGROUP_OOM_KILL_HISTORY',[x['code'] for x in d.assess(self.row(cg=cg))['checks']['resources']])
    def test_direct_failure_with_working_configured_proxy(self):
        n={'openai_direct':{'http':0,'error':'reset_or_connect'},'openai_proxy':{'http':401,'connect':200,'error':None},'proxy_source':'control_plane'}
        checks=d.assess(self.row(network=n))['checks']
        self.assertFalse(any(x['status']=='FAIL' for x in checks['openai_network']))
        self.assertIn({'status':'PASS','code':'CONNECT_AND_HTTPS_REACHED'},checks['proxy'])
        n['proxy_source']='environment_candidate'
        self.assertTrue(any(x['status']=='FAIL' for x in d.assess(self.row(network=n))['checks']['openai_network']))
    def test_missing_or_unconfirmed_remote_blocks_restart(self):
        for risk,gate in [('DIRTY','BLOCK'),('REMOTE_NOT_CONFIRMED','BLOCK'),('UNVERIFIED','UNKNOWN_BLOCK'),('REMOTE_SAVED_SNAPSHOT','MANUAL_QUIESCENCE_AND_RECHECK_REQUIRED')]:
            row=self.row();row['probe']['workspaces']=[{'risk':risk}]
            self.assertEqual(d.assess(row)['restart_gate'],gate)

if __name__=='__main__':unittest.main(verbosity=2)
