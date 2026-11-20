import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const name='dsh-copilot-acp-0.1.1.tgz',bytes=await readFile(name),expected='fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8';
if(createHash('sha256').update(bytes).digest('hex')!==expected)throw new Error('Artifact differs from validated bundle');
const code=String.raw`import pathlib,hashlib,json,base64
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation')
root.mkdir(parents=True,exist_ok=True)
if root.resolve()!=root:raise RuntimeError('Task root symlink forbidden')
parent=root/'.runtime'/'nas-transfer';parent.mkdir(parents=True,exist_ok=True)
if parent.resolve()!=parent:raise RuntimeError('Transfer parent symlink forbidden')
data=base64.b64decode('B64',validate=True)
expected='HASH'
if hashlib.sha256(data).hexdigest()!=expected:raise RuntimeError('Incoming checksum mismatch')
p=parent/'dsh-copilot-acp-0.1.1.tgz'
if p.exists():
 if p.is_symlink() or hashlib.sha256(p.read_bytes()).hexdigest()!=expected:raise RuntimeError('Existing transfer differs')
else:
 with p.open('xb') as f:f.write(data)
 p.chmod(0o600)
print(json.dumps({'path':str(p),'bytes':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'owner':'NAS transfer inbox writer; work verifier reads only','transport':'configured work SSH with WSL Ubuntu; text-safe base64 decoded on target'}))
`.replace('B64',bytes.toString('base64')).replace('HASH',expected);
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let output='';c.stdout.on('data',d=>output+=d);c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const result=JSON.parse(output.replace(/^\uFEFF/,''));await writeFile('evidence/work-bundle-transfer.json',JSON.stringify(result,null,2)+'\n');console.log(result);}
