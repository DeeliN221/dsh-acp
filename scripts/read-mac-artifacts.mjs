// Read-only fallback when supervisor_remote history times out. No DSH credentials or logs are read.
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code = String.raw`import pathlib,json,hashlib
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve()
if str(root)!='/Users/xbugs/projects/dsh-copilot-acp-validation': raise RuntimeError('Unexpected root')
evidence=root/'evidence'
files=[str(p.relative_to(root)) for p in evidence.iterdir() if p.is_file()] if evidence.is_dir() else []
result={'root':str(root),'files':files,'artifacts':{}}
for name in ['evidence/mac-official-probe.json','evidence/mac-official-prompt.json','evidence/mac-real-acceptance.json','evidence/refresh-before.json','evidence/refresh-after.json','evidence/bundle-transfer.json','evidence/mac-web-acceptance.json','evidence/mac-model-check-0.1.1.json','evidence/mac-provider-check.json','REPORT-MAC.md']:
 p=root/name
 if p.is_file() and root in p.resolve().parents:
  text=p.read_text()
  if len(text)<=100000: result['artifacts'][name]=text
p=root/'dsh-copilot-acp-0.1.0.tgz'
if p.is_file():result['bundleSha256']=hashlib.sha256(p.read_bytes()).hexdigest()
print(json.dumps(result,ensure_ascii=False))
`;
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','mac','python3 -'],{stdio:['pipe','pipe','pipe']});
let output='',size=0;child.stdout.on('data',d=>{size+=d.length;if(size>1024*1024)child.kill('SIGKILL');else output+=d;});child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});child.stdin.end(code);
const timer=setTimeout(()=>child.kill('SIGKILL'),25000);
const exit=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);
if(exit.code!==0){console.log(JSON.stringify({ok:false,error:'Read-only configured SSH artifact query did not complete',exit}));process.exitCode=1;}else{const value=JSON.parse(output);await writeFile('.runtime/mac-readonly-snapshot.json',JSON.stringify(value,null,2)+'\n');
for(const name of ['refresh-before.json','refresh-after.json','mac-web-acceptance.json','mac-model-check-0.1.1.json','mac-provider-check.json']){const raw=value.artifacts['evidence/'+name];if(raw)await writeFile('evidence/mac-'+name,JSON.stringify(JSON.parse(raw),null,2)+'\n');}
const raw=value.artifacts['evidence/mac-real-acceptance.json'];let acceptance;if(raw){acceptance=JSON.parse(raw);await writeFile('evidence/mac-real-acceptance.json',JSON.stringify({...acceptance,nasObservation:{transport:'configured SSH alias; read-only task evidence',path:value.root+'/evidence/mac-real-acceptance.json'}},null,2)+'\n');}
console.log(JSON.stringify({root:value.root,files:value.files,bundleSha256:value.bundleSha256,acceptance:acceptance?{updatedAt:acceptance.updatedAt,sdkPrompt:acceptance.sdkPrompt,bundle:acceptance.bundle,web:acceptance.web,runtime:acceptance.runtime,subscription:acceptance.subscription,readOnlyCheck:acceptance.readOnlyCheck?{status:acceptance.readOnlyCheck.status,load:acceptance.readOnlyCheck.load,queries:acceptance.readOnlyCheck.queries,providerConclusion:acceptance.readOnlyCheck.providerConclusion}:undefined}:undefined},null,2));}
