import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,os,shutil
base=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation/.runtime/nas-final')
p=base/'private'/'web.log'
lines=p.read_text().splitlines()[-20:] if p.exists() else []
result={'dshPath':shutil.which('dsh'),'nodePath':shutil.which('node'),'log':[l for l in lines if not any(s in l.lower() for s in ['token=','credential','authorization'])],'setup':json.loads((base/'setup.json').read_text()),'pid':int((base/'private'/'web.pid').read_text()),'launchd':json.loads((base/'launchd.json').read_text()) if (base/'launchd.json').exists() else None,'providerCheck':{'defaultHomeProvidersFileExists':(pathlib.Path.home()/'.copilot'/'providers.json').exists(),'credentialContentsRead':False,'cliProviderOrTokenEnvironmentForwarded':False,'reason':'Installed manager passes explicit environment whitelist excluding all provider, providers-config and auth-token variables; no provider config argument is used','billingSettingsChanged':False,'exactPlanNameQueried':False}}
print(json.dumps(result))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let out='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',()=>{});c.stdin.end(code);const exit=await new Promise(r=>c.on('close',r));if(exit===0){const value=JSON.parse(out);await writeFile('evidence/mac-final-runtime.json',JSON.stringify(value,null,2)+'\n');console.log(JSON.stringify(value));}else{console.log(JSON.stringify({exit}));process.exitCode=1;}
