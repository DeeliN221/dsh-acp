import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,hashlib
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation');result=[]
for name in ['evidence/work-official-probe.json','evidence/work-web-acceptance.json','REPORT-WORK.md']:
 p=root/name
 if not p.is_file() or root not in p.resolve().parents:raise RuntimeError('Invalid registered artifact')
 data=p.read_bytes();result.append({'path':str(p),'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
print(json.dumps(result))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let out='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),45000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const value=JSON.parse(out.trim());await writeFile('evidence/work-origin-artifact-hashes.json',JSON.stringify(value,null,2)+'\n');console.log(value);}
