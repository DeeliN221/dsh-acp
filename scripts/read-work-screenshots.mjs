import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const data=JSON.parse(await readFile('evidence/work-web-acceptance.json','utf8'));const wanted=data.screenshots.map(s=>s.path).filter(p=>/^evidence\/screenshots\/[0-9]+-[a-z0-9-]+\.png$/.test(p));if(!wanted.length)throw new Error('No declared task screenshots');
const code=String.raw`import pathlib,json,base64
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation');names=json.loads('NAMES');result=[];total=0
for name in names:
 p=root/name
 if not p.is_file() or root not in p.resolve().parents or p.stat().st_size>2097152:raise RuntimeError('Invalid declared task image')
 data=p.read_bytes();total+=len(data)
 if total>10485760:raise RuntimeError('Task screenshot bundle too large')
 result.append({'name':p.name,'base64':base64.b64encode(data).decode()})
print(json.dumps(result))
`.replace('NAMES',JSON.stringify(wanted));
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let out='',size=0;c.stdout.on('data',d=>{size+=d.length;if(size>15000000)c.kill('SIGKILL');else out+=d;});c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),60000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const results=[];for(const item of JSON.parse(out.trim())){const bytes=Buffer.from(item.base64,'base64');if(bytes.subarray(1,4).toString()!=='PNG')throw new Error('Not PNG');const path='evidence/work-web-'+item.name;await writeFile(path,bytes);results.push({path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}await writeFile('evidence/work-screenshot-manifest.json',JSON.stringify(results,null,2)+'\n');console.log(results);}
