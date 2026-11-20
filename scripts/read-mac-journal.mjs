// Only project protocol fields from this task's journal; never return thought chunks, _meta or credentials.
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,hashlib,datetime
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve()
p=root/'.runtime'/'official-state'/'display.jsonl'
result={'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'source':str(p),'sessions':[],'defaultProvidersFileExists':(pathlib.Path.home()/'.copilot'/'providers.json').exists()}
manifest=root/'.runtime'/'dsh-home'/'profiles'/'copilot-acp-poc-mac'/'node_modules'/'dsh-copilot-acp'/'package.json'
if manifest.is_file() and root in manifest.resolve().parents:result['installedVersion']=json.loads(manifest.read_text()).get('version')
sessions={}
if p.is_file() and root in p.resolve().parents:
 data=p.read_bytes();result['journalSha256']=hashlib.sha256(data).hexdigest()
 for raw in data.decode().splitlines():
  try:e=json.loads(raw)
  except:continue
  sid=e.get('id');s=sessions.setdefault(sid,{'pluginSessionId':sid,'seq':0,'types':{},'prompts':[],'text':'','toolEvents':[],'permissionEvents':[]})
  s['seq']=max(s['seq'],e.get('seq',0));t=e.get('type');s['types'][t]=s['types'].get(t,0)+1;d=e.get('data') or {}
  if t=='session_created':s['cwd']=d.get('cwd')
  elif t=='session_ready':s['acpSessionId']=d.get('sessionId');s['initialModel']=(d.get('models') or {}).get('currentModelId')
  elif t=='user_message':s['prompts'].append({'seq':e.get('seq'),'text':d.get('text','')[:1000]})
  elif t=='session_update':
   typ=d.get('sessionUpdate');key='update:'+str(typ);s['types'][key]=s['types'].get(key,0)+1
   if typ=='agent_message_chunk' and (d.get('content') or {}).get('type')=='text':s['text']+=d['content'].get('text','')
   if typ=='config_option_update':
    for opt in d.get('configOptions',[]):
     if opt.get('category')=='model' or opt.get('id')=='model':s['currentModelFromConfig']=opt.get('currentValue')
   if typ in ['tool_call','tool_call_update']:s['toolEvents'].append({k:d[k] for k in ['toolCallId','title','kind','status'] if k in d})
  elif t in ['permission_requested','permission_resolved']:s['permissionEvents'].append({'seq':e.get('seq'),'type':t,**{k:d[k] for k in ['requestId','turnId','optionId','reason'] if k in d}})
  elif t=='turn_finished':s['lastStopReason']=d.get('stopReason')
 for s in sessions.values():
  s['text']=s['text'][-12000:]
  cwd=pathlib.Path(s.get('cwd','/')).resolve()
  if root in cwd.parents and (root/'.runtime'/'official-workspaces') in cwd.parents:
   s['fileEffects']={}
   for name,expected in [('denied.txt','ACP_DENY_TEST'),('allowed.txt','ACP_ALLOW_TEST'),('cancelled.txt','ACP_CANCEL_TEST'),('cancel-now.txt','ACP_CANCEL_TEST')]:
    target=cwd/name;item={'exists':target.is_file() and not target.is_symlink()}
    if item['exists'] and root in target.resolve().parents:
     content=target.read_bytes();item.update({'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest(),'matchesExpected':content.decode(errors='replace')==expected,'matchesWithFinalNewline':content.decode(errors='replace')==expected+'\n','mtimeNs':target.stat().st_mtime_ns})
    s['fileEffects'][name]=item
 result['sessions']=list(sessions.values())
print(json.dumps(result,ensure_ascii=False))
`;
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let output='',size=0;child.stdout.on('data',d=>{size+=d.length;if(size>1048576)child.kill('SIGKILL');else output+=d;});child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});child.stdin.end(code);const timer=setTimeout(()=>child.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log(JSON.stringify({ok:false,exit}));process.exitCode=1;}else{const result=JSON.parse(output);await writeFile('evidence/mac-host-journal-summary.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));}
