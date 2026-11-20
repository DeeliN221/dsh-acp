import {spawn} from 'node:child_process';
const code=String.raw`import pathlib,subprocess,os,json,hashlib
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation').resolve()
base=root/'.runtime'/'nas-final'
if str(root)!='/Users/xbugs/projects/dsh-copilot-acp-validation':raise RuntimeError('Unexpected task root')
base.mkdir(parents=True,exist_ok=True)
if base.resolve()!=base:raise RuntimeError('Symlink forbidden')
pkg=root/'.runtime'/'nas-transfer'/'dsh-copilot-acp-0.1.1.tgz'
if hashlib.sha256(pkg.read_bytes()).hexdigest()!='fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8':raise RuntimeError('Artifact mismatch')
env=dict(os.environ);env['PATH']='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:'+env.get('PATH','');env['DSH_HOME']=str(base/'dsh-home')
profile=base/'dsh-home'/'profiles'/'copilot-acp-final'
private=base/'private';private.mkdir(exist_ok=True)
def run(args,name):
 with (private/name).open('w') as out:
  p=subprocess.run(args,cwd=root,env=env,stdout=out,stderr=subprocess.STDOUT,timeout=180)
 if p.returncode:raise RuntimeError(name+' exited '+str(p.returncode))
if not (profile/'package.json').exists():run(['dsh','--profile','copilot-acp-final','--from-default-profile','web','--dump-config'],'initial-config.log')
manifest=json.loads((profile/'package.json').read_text())
run(['npm','install','--prefix',str(profile),'--ignore-scripts','--no-audit','--no-fund',str(pkg)],'install.log')
manifest=json.loads((profile/'package.json').read_text());bundles=manifest['dsh']['profile']['bundles']
if 'dsh-copilot-acp' not in bundles:bundles.append('dsh-copilot-acp')
(profile/'package.json').write_text(json.dumps(manifest,indent=2)+'\n')
patch=profile/'cordis.patch.yml'
if patch.exists():previous=patch.read_text()
config={'executable':str(root/'node_modules'/'.bin'/'copilot'),'args':['--acp','--stdio','--no-auto-update','--disable-builtin-mcps','--no-custom-instructions','--log-level','none'],'workspaceRoot':str(base/'workspaces'),'stateDir':str(base/'state')}
patch.write_text(json.dumps([{'id':'dsh-copilot-acp','config':config},{'id':'session-telemetry-otel','disabled':True}],indent=2)+'\n')
run(['dsh','--profile','copilot-acp-final','--dump-config'],'verified-config.log')
actual=json.loads((profile/'node_modules'/'dsh-copilot-acp'/'package.json').read_text())['version']
result={'root':str(base),'profile':'copilot-acp-final','port':3199,'installedVersion':actual,'artifactSha256':hashlib.sha256(pkg.read_bytes()).hexdigest(),'owner':'NAS session-49b8e95e-3793-4882-a78a-6a4dafa8ca98 only; original Mac verifier has no write scope here'}
(base/'setup.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
`;
const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','ConnectionAttempts=1','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});child.stdin.end(code);const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});console.log(JSON.stringify({exit,output:output.trim()}));if(exit.code!==0)process.exitCode=1;
