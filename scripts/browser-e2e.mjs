import {chromium} from '../.runtime/browser/node_modules/playwright/index.mjs';
import {readFile,writeFile,mkdir,access,stat} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const context=await browser.newContext({viewport:{width:1360,height:950}}),page=await context.newPage(),errors=[];
page.on('pageerror',e=>errors.push(e.message));
const evidence={at:new Date().toISOString(),url:'http://127.0.0.1:3188/',backend:'SYNTHETIC stdio ACP fixture; NOT official model acceptance',checks:[],errors};
const rpc=async(endpoint,payload={})=>page.evaluate(async({endpoint,payload})=>{
 const r=await fetch('/copilot-acp/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:endpoint,payload})});
 const v=await r.json();if(!v.result.ok)throw new Error(v.result.error.message);return v.result.value;
},{endpoint,payload});
const ready=()=>page.getByRole('button',{name:'发送',exact:true});
const send=async text=>{const before=(await snapshot()).seq;await page.getByRole('textbox',{name:'消息',exact:true}).fill(text);await ready().click();await page.waitForFunction(async({id,before,text})=>{const r=await fetch('/copilot-acp/snapshot',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:'snapshot',payload:{id}})});const v=await r.json();return v.result?.value?.events.some(e=>e.seq>before&&e.type==='user_message'&&e.data.text===text);},{id:evidence.pluginSessionId,before,text});};
async function snapshot(){return await rpc('snapshot',{id:evidence.pluginSessionId});}
async function idle(){await page.waitForFunction(async(id)=>{const r=await fetch('/copilot-acp/snapshot',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:'snapshot',payload:{id}})});const v=await r.json();return v.result?.value?.state==='idle';},evidence.pluginSessionId);}
try{
 await mkdir('evidence',{recursive:true});
 const log=await readFile('.runtime/dsh-web.log','utf8');const url=log.split(/\s+/).find(s=>s.startsWith(evidence.url));if(!url)throw new Error('No bootstrap URL');
 await page.goto(url);if(await page.getByRole('button',{name:'Continue',exact:true}).count())await page.getByRole('button',{name:'Continue',exact:true}).click();
 await page.keyboard.press('Escape');await page.getByRole('button',{name:'Copilot',exact:true}).click();
 await page.waitForTimeout(800);await page.keyboard.press('Escape');
 const previous=await page.getByRole('combobox',{name:'选择 Copilot 会话'}).inputValue();
 await page.getByRole('button',{name:'新建会话',exact:true}).click();
 await page.waitForFunction(old=>{const s=document.querySelector('select[aria-label="选择 Copilot 会话"]');return s?.value&&s.value!==old;},previous);
 await page.getByText('会话详情',{exact:true}).waitFor();
 evidence.pluginSessionId=await page.getByRole('combobox',{name:'选择 Copilot 会话'}).inputValue();let s=await snapshot();evidence.acpSessionId=s.acpSessionId;evidence.cwd=s.cwd;
 await send('hello');await page.getByText('Synthetic response',{exact:true}).waitFor();await idle();evidence.checks.push('web prompt -> stdio agent_message_chunk stream -> rendered reply');
 await page.screenshot({path:'evidence/dsh-stream.png',fullPage:true});
 await send('permission');await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor();
 await page.screenshot({path:'evidence/dsh-permission.png',fullPage:true});
 await page.getByRole('button',{name:'拒绝本次',exact:true}).click();await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor({state:'hidden'});await idle();await assert.rejects(access(join(s.cwd,'allowed.txt')));evidence.checks.push('web reject_once -> no actual file');
 await send('permission');await page.getByRole('button',{name:'允许本次',exact:true}).click();await page.getByRole('button',{name:'允许本次',exact:true}).waitFor({state:'hidden'});await idle();assert.equal(await readFile(join(s.cwd,'allowed.txt'),'utf8'),'approved through ACP');evidence.checks.push('web allow_once -> actual allowed.txt matches expected content');
 await send('wait');await page.getByRole('button',{name:'取消任务',exact:true}).click();await idle();evidence.checks.push('web cancel -> cancelled response -> same idle session');
 await page.waitForTimeout(700);
 const beforeRefresh=await snapshot();
 const beforeDisplay=await page.locator('.acp-entry').allTextContents();
 const fileBefore=await stat(join(s.cwd,'allowed.txt'));
 await page.reload();await page.keyboard.press('Escape');await page.getByRole('button',{name:'Copilot',exact:true}).click();await page.getByText('Synthetic response',{exact:true}).first().waitFor();
 await page.waitForTimeout(800);await page.keyboard.press('Escape');
 s=await snapshot();assert.equal(s.acpSessionId,evidence.acpSessionId);
 const countType=(snapshot,type)=>snapshot.events.filter(e=>e.type===type).length;
 const refreshEvidence={sessionUnchanged:s.acpSessionId===beforeRefresh.acpSessionId,promptsBefore:countType(beforeRefresh,'user_message'),promptsAfter:countType(s,'user_message'),toolEventsBefore:beforeRefresh.events.filter(e=>e.type==='session_update'&&e.data.sessionUpdate==='tool_call').length,toolEventsAfter:s.events.filter(e=>e.type==='session_update'&&e.data.sessionUpdate==='tool_call').length,seqBefore:beforeRefresh.seq,seqAfter:s.seq,displayUnchanged:JSON.stringify(beforeDisplay)===JSON.stringify(await page.locator('.acp-entry').allTextContents())};
 assert.equal(refreshEvidence.promptsBefore,refreshEvidence.promptsAfter);assert.equal(refreshEvidence.toolEventsBefore,refreshEvidence.toolEventsAfter);assert.equal(refreshEvidence.seqBefore,refreshEvidence.seqAfter);assert(refreshEvidence.displayUnchanged);
 const fileAfter=await stat(join(s.cwd,'allowed.txt'));assert.equal(fileBefore.mtimeMs,fileAfter.mtimeMs);assert.equal(fileBefore.size,fileAfter.size);refreshEvidence.fileUnchanged=true;evidence.refreshNoReexecution=refreshEvidence;
 evidence.checks.push('page refresh -> same Host ACP session; identical prompt/tool counts, seq, display, file mtime/size');
 await send('hello');await idle();evidence.checks.push('post-refresh follow-up accepted by same ACP session');
 await send('permission');await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor();s=await snapshot();const p=s.pending[0];
 const pendingBefore=s;await page.reload();await page.keyboard.press('Escape');await page.getByRole('button',{name:'Copilot',exact:true}).click();await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor();await page.waitForTimeout(800);await page.keyboard.press('Escape');
 s=await snapshot();assert.equal(s.pending[0].requestId,p.requestId);assert.equal(s.events.filter(e=>e.type==='user_message').length,pendingBefore.events.filter(e=>e.type==='user_message').length);assert.equal(s.events.filter(e=>e.type==='permission_resolved').length,pendingBefore.events.filter(e=>e.type==='permission_resolved').length);evidence.checks.push('pending permission refresh keeps original request and neither approves nor resends');
 await page.getByRole('button',{name:'取消任务',exact:true}).click();await idle();s=await snapshot();assert.equal(s.pending.length,0);
 let stale=false;try{await rpc('approve',{id:s.id,acpSessionId:s.acpSessionId,requestId:p.requestId,turnId:p.turnId,optionId:'yes'});}catch{stale=true;}assert(stale);evidence.checks.push('pending web permission cancelled -> stale approval rejected');
 // Two actual page-created sessions expose the same fixture toolCallId; stale/wrong routing must fail.
 const firstId=evidence.pluginSessionId;
 await send('permission');await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor();const firstSnap=await snapshot(),firstPermission=firstSnap.pending[0];
 await page.getByRole('button',{name:'新建会话',exact:true}).click();await page.waitForFunction(old=>{const sel=document.querySelector('select[aria-label="选择 Copilot 会话"]');return sel?.value&&sel.value!==old;},firstId);
 const secondId=await page.getByRole('combobox',{name:'选择 Copilot 会话'}).inputValue();evidence.pluginSessionId=secondId;await page.getByText('会话详情',{exact:true}).waitFor();
 await send('permission');await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor();const secondSnap=await snapshot(),secondPermission=secondSnap.pending[0];assert.equal(firstPermission.toolCall.toolCallId,secondPermission.toolCall.toolCallId);
 const mismatches=[{id:secondId,acpSessionId:secondSnap.acpSessionId,requestId:firstPermission.requestId,turnId:firstPermission.turnId,optionId:'yes'},{id:firstId,acpSessionId:firstSnap.acpSessionId,requestId:secondPermission.requestId,turnId:secondPermission.turnId,optionId:'yes'}];
 for(const payload of mismatches){let rejected=false;try{await rpc('approve',payload);}catch{rejected=true;}assert(rejected);}
 assert.equal((await rpc('snapshot',{id:firstId})).pending[0].requestId,firstPermission.requestId);assert.equal((await snapshot()).pending[0].requestId,secondPermission.requestId);await assert.rejects(access(join(secondSnap.cwd,'allowed.txt')));
 evidence.crossSessionIsolation={firstId,secondId,sharedToolCallId:firstPermission.toolCall.toolCallId,misroutedApprovalsRejected:mismatches.length,pendingRequestsUnchanged:true};evidence.checks.push('two page-created sessions with identical toolCallId reject cross-session approval in both directions');
 await page.getByRole('button',{name:'拒绝本次',exact:true}).click();await page.getByRole('button',{name:'拒绝本次',exact:true}).waitFor({state:'hidden'});await idle();await rpc('cancel',{id:firstId});evidence.pluginSessionId=firstId;
 await page.getByRole('combobox',{name:'选择 Copilot 会话'}).selectOption(firstId);await page.getByText('会话详情',{exact:true}).waitFor();await idle();
 await context.setOffline(true);await page.waitForTimeout(750);await context.setOffline(false);await page.waitForTimeout(900);assert.equal((await snapshot()).acpSessionId,evidence.acpSessionId);await page.getByText('Failed to fetch',{exact:true}).waitFor({state:'hidden'});evidence.checks.push('browser transport disconnect/reconnect retains Host session and clears recovered error');
 await send('model-update');await idle();await page.getByText('会话详情',{exact:true}).click();await page.getByText('模型: mock-current-model',{exact:true}).waitFor();evidence.checks.push('installed model snapshot and visible details follow config_option_update');
 await page.screenshot({path:'evidence/dsh-refresh.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});await page.waitForTimeout(250);
 evidence.mobileButtons=await page.locator('button').evaluateAll(nodes=>nodes.slice(0,4).map(n=>({label:n.getAttribute('aria-label'),title:n.getAttribute('title')})));
 await page.keyboard.press('Escape');await page.waitForTimeout(500);
 await page.screenshot({path:'evidence/dsh-mobile.png',fullPage:true});evidence.horizontalOverflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
 s=await snapshot();evidence.eventTypes=[...new Set(s.events.map(e=>e.type+(e.type==='session_update'?':'+e.data.sessionUpdate:'')))];assert.deepEqual(errors,[]);evidence.passed=true;
}catch(e){evidence.passed=false;evidence.failure=e.message;await page.screenshot({path:'evidence/dsh-failure.png',fullPage:true}).catch(()=>{});process.exitCode=1;}
finally{await writeFile('evidence/browser-e2e.json',JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence,null,2));await browser.close();}
