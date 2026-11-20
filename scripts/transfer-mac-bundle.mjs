// One artifact transfer; NAS owns only the dedicated transfer inbox, never remote implementation files.
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const name=process.argv[2]??'dsh-copilot-acp-0.1.0.tgz';
if(!/^dsh-copilot-acp-0\.1\.[01]\.tgz$/.test(name))throw new Error('Unexpected artifact name');
const bytes=await readFile(name),expected=createHash('sha256').update(bytes).digest('hex');
const code=String.raw`import pathlib,sys,hashlib,json
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve()
if str(root)!='/Users/xbugs/projects/dsh-copilot-acp-validation':raise RuntimeError('Unexpected root')
parent=root/'.runtime'/'nas-transfer'
parent.mkdir(parents=True,exist_ok=True)
if parent.resolve()!=parent:raise RuntimeError('Transfer parent symlink forbidden')
p=parent/'${name}'
data=sys.stdin.buffer.read()
expected='${expected}'
if hashlib.sha256(data).hexdigest()!=expected:raise RuntimeError('Incoming artifact checksum mismatch')
if p.exists():
 if p.is_symlink() or hashlib.sha256(p.read_bytes()).hexdigest()!=expected:raise RuntimeError('Existing transfer differs')
else:
 with p.open('xb') as f:f.write(data)
 p.chmod(0o600)
print(json.dumps({'path':str(p),'bytes':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'owner':'NAS transfer inbox writer; Mac verifier reads only'}))
`;
const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','mac','python3 -c '+quote(code)],{stdio:['pipe','pipe','pipe']});let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});child.stdin.end(bytes);const timer=setTimeout(()=>child.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log(JSON.stringify({ok:false,exit}));process.exitCode=1;}else console.log(output.trim());
