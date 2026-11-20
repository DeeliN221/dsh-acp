import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,os,socket,hashlib,datetime
root=pathlib.Path('/home/zzl/projects/dsh-copilot-acp-validation');cli=pathlib.Path('/home/zzl/.local/bin/copilot');real=cli.resolve()
result={'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'cliPath':str(cli),'cliRealPath':str(real),'credentialContentsRead':False,'globalFilesModified':False,'defaultProvidersFileExists':(pathlib.Path.home()/'.copilot'/'providers.json').exists(),'profiles':[]}
for parent in list(real.parents)[:5]:
 p=parent/'package.json'
 if p.is_file():
  try:pkg=json.loads(p.read_text())
  except:continue
  if pkg.get('name','').startswith('@github/copilot'):
   result['officialPackage']={'name':pkg.get('name'),'version':pkg.get('version'),'manifest':str(p)};break
homes=[]
for parent in [root,root/'.runtime']:
 if parent.is_dir():homes.extend(p for p in parent.iterdir() if p.is_dir() and (p/'profiles').is_dir())
for home in homes:
 base=home/'profiles'
 for p in base.glob('*/package.json'):
  if root not in p.resolve().parents:continue
  pkg=json.loads(p.read_text());installed=p.parent/'node_modules'/'dsh-copilot-acp'/'package.json';version=None
  if installed.is_file() and root in installed.resolve().parents:version=json.loads(installed.read_text()).get('version')
  result['profiles'].append({'path':str(p.parent),'bundles':pkg.get('dsh',{}).get('profile',{}).get('bundles'),'installedCopilotBundleVersion':version})
result['taskCopilotProcesses']=[]
for proc in pathlib.Path('/proc').iterdir():
 if not proc.name.isdigit():continue
 try:
  cwd=(proc/'cwd').resolve(strict=True)
  if cwd!=root and root not in cwd.parents:continue
  exe=(proc/'exe').resolve(strict=True)
  if exe.name=='copilot':result['taskCopilotProcesses'].append({'pid':int(proc.name),'exe':str(exe),'cwd':str(cwd)})
 except (OSError,RuntimeError):continue
s=socket.socket();s.settimeout(2);result['loopback3208Listening']=s.connect_ex(('127.0.0.1',3208))==0;s.close()
print(json.dumps(result))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','work','wsl.exe -d Ubuntu --exec python3 -'],{stdio:['pipe','pipe','pipe']});let out='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',()=>{});c.stdin.on('error',()=>{});c.stdin.end(code);const timer=setTimeout(()=>c.kill('SIGKILL'),25000);const exit=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timer);if(exit.code!==0){console.log({ok:false,exit});process.exitCode=1;}else{const value=JSON.parse(out.trim());await writeFile('evidence/work-runtime-audit.json',JSON.stringify(value,null,2)+'\n');console.log(value);}
