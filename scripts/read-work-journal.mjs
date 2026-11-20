import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,datetime,hashlib
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation');journals=[]
for parent in [root,root/'.runtime']:
 if parent.is_dir():
  for d in parent.iterdir():
   p=d/'display.jsonl'
   if d.is_dir() and p.is_file() and root in p.resolve().parents:journals.append(p)
result={'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'journals':[]}
for path in journals:
 with path.open('rb') as source:data=source.read(2097152)
 sessions={}
 for line in data.decode().splitlines():
  try:e=json.loads(line)
  except:continue
  d=e.get('data') or {};kind=e.get('type');sid=e.get('id');s=sessions.setdefault(sid,{'pluginSessionId':sid,'seq':0,'types':{},'prompts':[],'agentText':'','permissions':[],'tools':[]})
  s['seq']=max(s['seq'],e.get('seq',0));s['types'][kind]=s['types'].get(kind,0)+1
  if kind=='session_created':s['cwd']=d.get('cwd')
  elif kind=='initialized':s['agentInfo']=d.get('agentInfo')
  elif kind=='session_ready':s['acpSessionId']=d.get('sessionId');s['initialModel']=(d.get('models') or {}).get('currentModelId')
  elif kind=='user_message':s['prompts'].append({'seq':e.get('seq'),'text':d.get('text','')[:500]})
  elif kind=='session_update':
   u=d.get('sessionUpdate');s['types']['update:'+str(u)]=s['types'].get('update:'+str(u),0)+1
   if u=='agent_message_chunk' and (d.get('content') or {}).get('type')=='text':s['agentText']+=d['content'].get('text','')
   if u=='config_option_update':
    for option in d.get('configOptions',[]):
     if option.get('category')=='model' or option.get('id')=='model':s['currentModel']=option.get('currentValue')
   if u in ['tool_call','tool_call_update']:s['tools'].append({k:d[k] for k in ['toolCallId','title','kind','status'] if k in d})
  elif kind in ['permission_requested','permission_resolved']:s['permissions'].append({'type':kind,'seq':e.get('seq'),**{k:d[k] for k in ['requestId','turnId','optionId','reason'] if k in d}})
  elif kind=='turn_finished':s['lastStopReason']=d.get('stopReason')
 for s in sessions.values():
  s['agentText']=s['agentText'][-8000:];cwd=pathlib.Path(s.get('cwd','/')).resolve()
  if root in cwd.parents:
   s['fileEffects']={}
   for name in ['denied.txt','allowed.txt','pending.txt','cancelled.txt','cancel-now.txt']:
    p=cwd/name;item={'exists':p.is_file() and not p.is_symlink()}
    if item['exists'] and root in p.resolve().parents:
     content=p.read_bytes();item.update({'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest(),'mtimeNs':str(p.stat().st_mtime_ns),'matchesAllowedLiteral':content==b'ALLOWED_ACP' if name=='allowed.txt' else None})
    s['fileEffects'][name]=item
 result['journals'].append({'path':str(path),'fileBytes':path.stat().st_size,'readBytes':len(data),'truncated':path.stat().st_size>len(data),'sha256':hashlib.sha256(data).hexdigest(),'sessions':list(sessions.values())})
print(json.dumps(result,ensure_ascii=False))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let out='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),60000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const value=JSON.parse(out.trim());await writeFile('evidence/work-host-journal-summary.json',JSON.stringify(value,null,2)+'\n');console.log(JSON.stringify(value,null,2));}
