import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,hashlib,datetime
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation')
if root.resolve()!=root:raise RuntimeError('Unexpected task root')
result={'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'root':str(root),'files':[],'artifacts':{}}
p=root/'evidence'
if p.is_dir():result['files']=[x.name for x in p.iterdir() if x.is_file()]
for name in ['evidence/work-official-probe.json','evidence/work-web-acceptance.json','REPORT-WORK.md']:
 p=root/name
 if p.is_file() and root in p.resolve().parents and p.stat().st_size<200000:result['artifacts'][name]=p.read_text()
print(json.dumps(result,ensure_ascii=False))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let out='',size=0;c.stdout.on('data',d=>{size+=d.length;if(size>1048576)c.kill('SIGKILL');else out+=d;});c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const value=JSON.parse(out.trim().replace(/^\uFEFF/,''));const saved=[];for(const [name,text] of Object.entries(value.artifacts)){const target='evidence/'+name.split('/').at(-1);try{await readFile(target);}catch(e){if(e.code!=='ENOENT')throw e;}await writeFile(target,text);saved.push(target);}
const probe=value.artifacts['evidence/work-official-probe.json'];const web=value.artifacts['evidence/work-web-acceptance.json'];console.log(JSON.stringify({observedAt:value.observedAt,files:value.files,saved,probe:probe?(()=>{const p=JSON.parse(probe);return {generatedAt:p.generatedAt,cli:p.cli,agentInfo:p.initialize?.agentInfo,acpSessionId:p.sessionNew?.sessionId,model:p.configOptionUpdates?.flat()?.find(o=>o.category==='model')?.currentValue??p.sessionNew?.models?.currentModelId,response:p.prompt?.chunks?.map(c=>c.text??'').join(''),stopReason:p.prompt?.stopReason,updateKinds:p.updateKinds,errors:p.errors,finished:p.finished};})():undefined,web:web?JSON.parse(web):undefined},null,2));}
