import {spawn} from 'node:child_process';
const code=String.raw`import pathlib,json,os,socket
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation')
result={'home':os.environ.get('HOME'),'xdgConfigHome':os.environ.get('XDG_CONFIG_HOME'),'xdgDataHome':os.environ.get('XDG_DATA_HOME'),'scripts':[p.name for p in root.glob('*.mjs')],'listeners':{}}
for port in [3080,3198,3199]:
 s=socket.socket();s.settimeout(2);result['listeners'][str(port)]=s.connect_ex(('127.0.0.1',port))==0;s.close()
for label,path in [('original',root/'.runtime'/'dsh-home'/'profiles'/'copilot-acp-poc-mac'/'cordis.patch.yml'),('final',root/'.runtime'/'nas-final'/'dsh-home'/'profiles'/'copilot-acp-final'/'cordis.patch.yml')]:
 if path.is_file():
  text=path.read_text()
  try:
   patch=json.loads(text)
   result[label]=[{'id':e.get('id'),'config':{k:v for k,v in (e.get('config') or {}).items() if k in ['executable','args','workspaceRoot','stateDir']}} for e in patch if e.get('id')=='dsh-copilot-acp']
  except:result[label]={'format':'non-json','safeLines':[l for l in text.splitlines() if any(k in l for k in ['executable:','args:','--no-','--disable-','--stdio','--acp'])]}
result['probeEnvironmentSource']={name:[l for l in (root/name).read_text().splitlines() if any(k in l for k in ['const keys','const env','spawn(','HOME','env:','session/new'])] for name in ['probe.mjs','probe-real.mjs']}
result['finalConfigSafeLines']=[l for l in (root/'.runtime'/'nas-final'/'private'/'verified-config.log').read_text().splitlines() if any(x in l for x in ['dsh-copilot-acp','executable:','workspaceRoot:','stateDir:'])]
print(json.dumps(result))
`;
const c=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','mac','python3 -'],{stdio:['pipe','pipe','pipe']});let out='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',()=>{});c.stdin.end(code);const exit=await new Promise(r=>c.on('close',r));console.log(JSON.stringify({exit,output:out.trim()}));
