import {chromium} from '../.runtime/browser/node_modules/playwright/index.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFile} from 'node:fs/promises';
const code=String.raw`import pathlib,json,re,subprocess
root=pathlib.Path('/Users/xbugs/projects/dsh-copilot-acp-validation')
base=root/'.runtime'/'nas-final'
text=(base/'private'/'web.log').read_text()
urls=re.findall(r'http://127\.0\.0\.1:3199/[^\s]*',text)
if not urls:raise RuntimeError('No final instance bootstrap URL')
launch=base/'launchd.json'
if launch.exists():
 status=subprocess.run(['launchctl','print',json.loads(launch.read_text())['service']],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
 pid=re.search(r'pid = (\d+)',status.stdout)
 if not pid:raise RuntimeError('Task launch job has no running PID')
 (base/'private'/'web.pid').write_text(pid.group(1))
p=base/'dsh-home'/'profiles'/'copilot-acp-final'/'node_modules'/'dsh-copilot-acp'/'package.json'
print(json.dumps({'bootstrap':urls[-1],'version':json.loads(p.read_text())['version'],'pid':int((base/'private'/'web.pid').read_text()),'providersFileExists':(pathlib.Path.home()/'.copilot'/'providers.json').exists()}))
`;
const {stdout}=await promisify(execFile)('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=8','mac','python3 -c '+"'"+code.replaceAll("'","'\"'\"'")+"'"],{timeout:20000,maxBuffer:100000});
const metadata=JSON.parse(stdout);
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const page=await browser.newPage({viewport:{width:1360,height:950}});const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.message));
const evidence={at:new Date().toISOString(),backend:'Official GitHub Copilot CLI on Mac, installed DSH bundle, browser on NAS over loopback-only SSH tunnel',url:'http://127.0.0.1:3199/',installedVersion:metadata.version,remotePid:metadata.pid,providersFileExists:metadata.providersFileExists,pageErrors,passed:false};
const call=(endpoint,payload={})=>page.evaluate(async({endpoint,payload})=>{const r=await fetch('/copilot-acp/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:endpoint,payload})});const v=await r.json();if(!v.result.ok)throw new Error(v.result.error.message);return v.result.value;},{endpoint,payload});
async function click(locator){for(let i=0;i<5;i++){try{await locator.click({timeout:2000});return;}catch(e){const proceed=page.getByRole('button',{name:/^(Continue|继续)$/});if(await proceed.isVisible())await proceed.click();else await page.keyboard.press('Escape');if(i===4)throw e;}}}
try{
 if(metadata.version!=='0.1.1')throw new Error('Wrong installed artifact version');
 await page.goto(metadata.bootstrap);await page.waitForTimeout(900);
 const next=page.getByRole('button',{name:/^(Continue|继续)$/});if(await next.count())await click(next);
 await click(page.getByRole('button',{name:'Copilot',exact:true}));await page.waitForTimeout(900);await page.keyboard.press('Escape');
 await click(page.getByRole('button',{name:'新建会话',exact:true}));await page.getByText('会话详情',{exact:true}).waitFor({timeout:45000});
 const id=await page.getByRole('combobox',{name:'选择 Copilot 会话'}).inputValue();evidence.pluginSessionId=id;
 await page.getByRole('textbox',{name:'消息',exact:true}).fill('Reply exactly MODEL_SYNC_OK. Do not use tools.');await click(page.getByRole('button',{name:'发送',exact:true}));
 await page.getByText('MODEL_SYNC_OK',{exact:true}).waitFor({timeout:90000});
 await page.waitForFunction(async id=>{const r=await fetch('/copilot-acp/snapshot',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:'snapshot',payload:{id}})});const v=await r.json();return v.result?.value?.state==='idle';},id,{timeout:90000});
 await page.waitForTimeout(900);let s=await call('snapshot',{id});evidence.acpSessionId=s.acpSessionId;evidence.currentModel=s.models?.currentModelId;evidence.cliVersion=s.initialize?.agentInfo?.version;
 const changes=s.events.filter(e=>e.type==='session_update'&&e.data.sessionUpdate==='config_option_update').flatMap(e=>e.data.configOptions??[]).filter(o=>o.category==='model'||o.id==='model');evidence.configModel=changes.at(-1)?.currentValue;
 if(!evidence.configModel||evidence.currentModel!==evidence.configModel)throw new Error('Snapshot model does not match protocol config update');
 await click(page.getByText('会话详情',{exact:true}));await page.getByText('模型: '+evidence.currentModel,{exact:true}).waitFor();
 evidence.agentChunks=s.events.filter(e=>e.type==='session_update'&&e.data.sessionUpdate==='agent_message_chunk').length;
 evidence.beforeRefresh={seq:s.seq,prompts:s.events.filter(e=>e.type==='user_message').length,toolEvents:s.events.filter(e=>e.type==='session_update'&&['tool_call','tool_call_update'].includes(e.data.sessionUpdate)).length};
 await page.screenshot({path:'evidence/mac-final-model-0.1.1.png',fullPage:true});
 await page.reload();await page.waitForTimeout(700);await page.keyboard.press('Escape');await click(page.getByRole('button',{name:'Copilot',exact:true}));await page.getByText('MODEL_SYNC_OK',{exact:true}).waitFor();await page.waitForTimeout(800);await page.keyboard.press('Escape');s=await call('snapshot',{id});
 evidence.afterRefresh={seq:s.seq,prompts:s.events.filter(e=>e.type==='user_message').length,toolEvents:s.events.filter(e=>e.type==='session_update'&&['tool_call','tool_call_update'].includes(e.data.sessionUpdate)).length};
 if(JSON.stringify(evidence.beforeRefresh)!==JSON.stringify(evidence.afterRefresh)||s.acpSessionId!==evidence.acpSessionId||s.models?.currentModelId!==evidence.currentModel)throw new Error('Refresh changed session, model, or event counts');
 const detail=page.getByText('会话详情',{exact:true});if(!await page.getByText('模型: '+evidence.currentModel,{exact:true}).isVisible())await click(detail);await page.getByText('模型: '+evidence.currentModel,{exact:true}).waitFor();
 await page.screenshot({path:'evidence/mac-final-refresh-0.1.1.png',fullPage:true});
 evidence.eventTypes=[...new Set(s.events.map(e=>e.type+(e.type==='session_update'?':'+e.data.sessionUpdate:'')))];evidence.passed=true;evidence.noToolsUsed=evidence.afterRefresh.toolEvents===0;
}catch(e){evidence.error=e.message.replaceAll(metadata.bootstrap,'[private instance bootstrap URL]').replace(/token=[^\s&]+/gi,'token=[redacted]');await page.screenshot({path:'evidence/mac-final-failure.png',fullPage:true}).catch(()=>{});process.exitCode=1;}finally{await writeFile('evidence/mac-final-0.1.1.json',JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence,null,2));await browser.close();}
