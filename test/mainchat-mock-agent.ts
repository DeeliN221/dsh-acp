// Integration fixture: real ACP stdio, synthetic output and isolated file effects only.
import { agent,ndJsonStream,PROTOCOL_VERSION,RequestError } from '@agentclientprotocol/sdk';
import type { SessionConfigOption,ToolCall } from '@agentclientprotocol/sdk';
import { Readable,Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const gemini=process.argv.includes('--agy');const sessions=new Map();
const available=[{value:'gemini-synthetic',name:'Gemini Synthetic · 模拟验收'},{value:'gemini-next',name:'Gemini Next · 模拟验收'},{value:'claude-synthetic',name:'Claude Synthetic · 模拟验收'},{value:'claude-next',name:'Claude Next · 模拟验收'},{value:'claude-refused',name:'Claude Refused · 模拟验收'},{value:'gpt-excluded',name:'Excluded GPT'}];
const options=(s):SessionConfigOption[]=>[{id:'model',name:'Model',category:'model',type:'select',currentValue:s.model,options:available}];
const app=agent().onRequest('initialize',()=>({protocolVersion:PROTOCOL_VERSION,agentCapabilities:{loadSession:false},agentInfo:{name:'SYNTHETIC main-chat acceptance fixture',version:'2'}}))
.onRequest('session/new',({params})=>{const sessionId=randomUUID(),s={cwd:params.cwd,model:gemini?'gemini-synthetic':'claude-synthetic'};sessions.set(sessionId,s);return {sessionId,configOptions:options(s)};})
.onRequest('session/set_config_option',async({params})=>{const s=sessions.get(params.sessionId);await new Promise(r=>setTimeout(r,80));if(params.value==='claude-refused')throw RequestError.invalidParams('Synthetic model switch refused');s.model=params.value;return {configOptions:options(s)};})
.onNotification('session/cancel',({params})=>sessions.get(params.sessionId)?.cancel?.())
.onRequest('session/prompt',async({params,client})=>{
 const s=sessions.get(params.sessionId),text=params.prompt.map(p=>p.type==='text'?p.text:'').join('\n');
 if(text==='auth-expired')throw RequestError.authRequired();
 const update=update=>client.notify('session/update',{sessionId:params.sessionId,update});
 if(text==='retry'){
  await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Info: Response was interrupted due to a server error. Retrying...'}});
  await update({sessionUpdate:'usage_update',used:24797,size:200000});
  await update({sessionUpdate:'agent_message_chunk',messageId:'synthetic-recovered',content:{type:'text',text:'SYNTHETIC recovered'}});
  return {stopReason:'end_turn'};
 }
 if(text==='wait')return new Promise(resolve=>{s.cancel=()=>resolve({stopReason:'cancelled'});});
 if(text==='permission'){
  const path=join(s.cwd,'allowed.txt');const toolCall:ToolCall={toolCallId:'shared-tool-id',title:'模拟：写入 allowed.txt',kind:'edit',status:'pending',rawInput:{path,content:'ACP_APPROVED'}};
  await update({sessionUpdate:'tool_call',...toolCall});
  const decision=await client.request('session/request_permission',{sessionId:params.sessionId,toolCall,options:[{optionId:'yes',kind:'allow_once',name:'Allow once'},{optionId:'no',kind:'reject_once',name:'Reject once'}]});
  const allowed=decision.outcome.outcome==='selected'&&decision.outcome.optionId==='yes';
  if(allowed)await writeFile(path,'ACP_APPROVED');
  await update({sessionUpdate:'tool_call_update',toolCallId:toolCall.toolCallId,status:allowed?'completed':'failed',content:allowed?[{type:'diff',path,oldText:'',newText:'ACP_APPROVED'}]:[]});
 }
 await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'SYNTHETIC '+s.model+': '}});
 await new Promise(r=>setTimeout(r,180));
 await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:text==='permission'?'tool settled':text}});
 return {stopReason:'end_turn'};
});
app.connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));
