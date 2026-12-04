// Synthetic ACP agent, no network/model use. The protocol crosses real stdio pipes.
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ToolCall } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const sessions=new Map();
const app=agent().onRequest('initialize',()=>({protocolVersion:PROTOCOL_VERSION,agentCapabilities:{loadSession:false},agentInfo:{name:'SYNTHETIC ACP fixture',version:'1'}}))
.onRequest('session/new',async({params,client})=>{const sessionId=randomUUID();sessions.set(sessionId,{cwd:params.cwd});if(process.argv.includes('--early-update')){await client.notify('session/update',{sessionId:'wrong-session',update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'wrong',description:'must not be replayed'}]}});await client.notify('session/update',{sessionId,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'usage',description:'fixture usage'}]}});}return {sessionId,models:{currentModelId:'mock-only',availableModels:[{modelId:'mock-only',name:'Synthetic fixture'}]}};})
.onNotification('session/cancel',({params})=>{sessions.get(params.sessionId)?.cancel?.();})
.onRequest('session/prompt',async({params,client})=>{
 const s=sessions.get(params.sessionId),first=params.prompt[0],text=first.type==='text'?first.text:undefined;
 const update=update=>client.notify('session/update',{sessionId:params.sessionId,update});
 if(text==='model-update'){await update({sessionUpdate:'config_option_update',configOptions:[{id:'model',name:'Model',category:'model',type:'select',currentValue:'mock-current-model',options:[{value:'mock-current-model',name:'Updated fixture model'}]}]});}
 if(text==='exit'){process.exit(9);}
 if(text==='wait'||text==='ignore-cancel'){return await new Promise(resolve=>{s.cancel=text==='wait'?()=>resolve({stopReason:'cancelled'}):()=>{};});}
 if(text==='permission'){
  const toolCall: ToolCall={toolCallId:'shared-fixture-tool-call-id',title:'Create allowed.txt in synthetic workspace',kind:'edit',status:'pending',rawInput:{path:join(s.cwd,'allowed.txt')}};
  await update({sessionUpdate:'tool_call',...toolCall});
  const answer=await client.request('session/request_permission',{sessionId:params.sessionId,toolCall,options:[{optionId:'yes',kind:'allow_once',name:'Allow once'},{optionId:'no',kind:'reject_once',name:'Reject once'},{optionId:'forever',kind:'allow_always',name:'Always allow'}]});
  const allowed=answer.outcome.outcome==='selected'&&answer.outcome.optionId==='yes';
  if(allowed)await writeFile(join(s.cwd,'allowed.txt'),'approved through ACP');
  await update({sessionUpdate:'tool_call_update',toolCallId:toolCall.toolCallId,status:allowed?'completed':'failed'});
 }
 await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Synthetic '}});
 await new Promise(r=>setTimeout(r,30));
 await update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'response'}});
 return {stopReason:'end_turn'};
});
app.connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));
