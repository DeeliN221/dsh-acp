// Synthetic ACP agent, no network/model use. The protocol crosses real stdio pipes.
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { SessionConfigOption, ToolCall } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const sessions=new Map();
// `--load-session` makes this fixture declare (and answer) ACP `session/load`,
// the capability the real engines advertise; the default keeps the old shape.
const loadable=process.argv.includes('--load-session');
const models={currentModelId:'mock-only',availableModels:[{modelId:'mock-only',name:'Synthetic fixture'},{modelId:'mock-preferred',name:'Synthetic preferred'}]};
const effort={id:'reasoning_effort',name:'Reasoning Effort',category:'thought_level',type:'select' as const,currentValue:'medium',options:[{value:'low',name:'low'},{value:'medium',name:'medium'},{value:'high',name:'high'},{value:'xhigh',name:'xhigh'}]};
const configOptions=():SessionConfigOption[]=>[{id:'model',name:'Model',category:'model',type:'select' as const,currentValue:models.currentModelId,options:models.availableModels.map(entry=>({value:entry.modelId,name:entry.name}))},effort];
const app=agent().onRequest('initialize',()=>({protocolVersion:PROTOCOL_VERSION,agentCapabilities:{loadSession:loadable},agentInfo:{name:'SYNTHETIC ACP fixture',version:'1'}}));
// The pinned SDK types predate `session/load`; register the handler on the same
// app at its wire shape instead of widening every neighbouring overload.
(app as unknown as { onRequest(method: string, handler: (context: { params: { sessionId: string; cwd: string } }) => unknown): unknown })
 .onRequest('session/load',({params})=>{if(!loadable)throw new Error('session/load is not supported by this fixture');sessions.set(params.sessionId,{cwd:params.cwd,loaded:true});return {models,configOptions:configOptions()};});
app.onRequest('session/new',async({params,client})=>{const sessionId=randomUUID();sessions.set(sessionId,{cwd:params.cwd});if(process.argv.includes('--early-update')){await client.notify('session/update',{sessionId:'wrong-session',update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'wrong',description:'must not be replayed'}]}});await client.notify('session/update',{sessionId,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'usage',description:'fixture usage'}]}});}return {sessionId,models,configOptions:configOptions()};})
// A resumed engine session re-applies the conversation's confirmed model/effort.
.onRequest('session/set_config_option',async({params})=>{if(params.configId==='model')models.currentModelId=String(params.value);if(params.configId===effort.id)effort.currentValue=String(params.value);return {configOptions:configOptions()};})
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
