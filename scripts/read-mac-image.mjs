import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const name=process.argv[2];if(!/^web-[a-z0-9-]+\.png$/.test(name??''))throw new Error('Only named task Web screenshots can be copied');
const code=String.raw`import pathlib,sys
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve()
p=root/'evidence'/'NAME'
if root not in p.resolve().parents or not p.is_file() or p.stat().st_size>10485760:raise RuntimeError('Invalid task image')
sys.stdout.buffer.write(p.read_bytes())
`.replace('NAME',name);
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','mac','python3 -'],{stdio:['pipe','pipe','pipe']});const chunks=[];let size=0;child.stdout.on('data',d=>{size+=d.length;if(size>10485760)child.kill('SIGKILL');else chunks.push(d);});child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});child.stdin.end(code);const timer=setTimeout(()=>child.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log(JSON.stringify({ok:false,exit}));process.exitCode=1;}else{const bytes=Buffer.concat(chunks);if(bytes.subarray(1,4).toString()!=='PNG')throw new Error('Not a PNG');const path='evidence/mac-'+name;await writeFile(path,bytes);console.log(JSON.stringify({path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),source:'/Users/xbugs/projects/dsh-copilot-acp-validation/evidence/'+name}));}
