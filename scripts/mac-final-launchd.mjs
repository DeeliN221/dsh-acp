import {spawn} from 'node:child_process';
const code=String.raw`import pathlib,os,subprocess,json,plistlib,signal
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve();base=root/'.runtime'/'nas-final'
if str(base)!='/Users/xbugs/projects/dsh-copilot-acp-validation/.runtime/nas-final' or base.resolve()!=base:raise RuntimeError('Invalid task root')
label='site.xbugs.dsh-copilot-acp-final';domain='gui/'+str(os.getuid());service=domain+'/'+label
probe=subprocess.run(['launchctl','print',service],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
if probe.returncode==0:print(json.dumps({'service':service,'alreadyRegistered':True}));raise SystemExit(0)
pid=int((base/'private'/'web.pid').read_text())
p=subprocess.run(['ps','-p',str(pid),'-o','args='],stdout=subprocess.PIPE,text=True)
if p.returncode==0:
 if 'copilot-acp-final' not in p.stdout:raise RuntimeError('PID no longer belongs to task profile; refusing signal')
 os.kill(pid,signal.SIGTERM)
allowed=['PATH','HOME','USERPROFILE','XDG_CONFIG_HOME','XDG_DATA_HOME','TMPDIR','TEMP','SystemRoot','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY','LANG']
env={k:os.environ[k] for k in allowed if k in os.environ};env['DSH_HOME']=str(base/'dsh-home')
plist={'Label':label,'ProgramArguments':['/Users/xbugs/.local/bin/dsh','--profile','copilot-acp-final','--host','127.0.0.1','--port','3199','--no-open'],'WorkingDirectory':str(root),'EnvironmentVariables':env,'StandardOutPath':str(base/'private'/'web.log'),'StandardErrorPath':str(base/'private'/'web.log'),'RunAtLoad':True,'KeepAlive':False,'ProcessType':'Interactive'}
path=base/'private'/'final-launch-agent.plist'
if path.exists():previous=path.read_bytes()
path.write_bytes(plistlib.dumps(plist));path.chmod(0o600)
p=subprocess.run(['launchctl','bootstrap',domain,str(path)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
if p.returncode:raise RuntimeError('Task GUI domain bootstrap exited '+str(p.returncode)+': '+p.stderr[:300])
result={'service':service,'plist':str(path),'stop':'launchctl bootout '+service,'purpose':'Task isolated verification only; no existing launchd service restarted','tokenEnvForwarded':False}
(base/'launchd.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d);c.stdin.end(code);const exit=await new Promise(r=>c.on('close',r));console.log(JSON.stringify({exit,output:out.trim(),error:exit?err.slice(-600):undefined}));if(exit!==0)process.exitCode=1;
