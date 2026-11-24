// Official initialize/session-new only. Never sends a prompt, authenticates, or reads credentials.
import { UnifiedManager } from '../src/unified-manager.mjs';
import { mkdir,stat,writeFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { randomUUID } from 'node:crypto';
const root=resolve(process.argv[2]??'.official-probe');
const copilot=process.argv[3];const agy=process.argv[4]??'agy';
if(!copilot)throw new Error('Explicit isolated official Copilot path required');
await mkdir(root,{recursive:true,mode:0o700});
const cwd=join(root,'workspace');await mkdir(cwd,{recursive:true,mode:0o700});
const ownerIdentity={userId:'owner-official-probe',device:'NAS'};
const result={at:new Date().toISOString(),kind:'official protocol probe',clientInfo:{name:'dsh-unified-acp',version:'0.2.0'},generationRequests:0,credentialsRead:false,engines:[]};
let byokFile=false;
try{await stat(join(process.env.HOME,'.copilot','providers.json'));byokFile=true;}catch(e){if(e.code!=='ENOENT')throw e;}
const manager=new UnifiedManager({ownerIdentity,workspaceRoot:join(root,'workspaces'),stateDir:join(root,'state'),home:process.env.HOME,
  engines:{agy:{executable:agy,args:['acp']},copilot:{executable:copilot,args:['--acp','--stdio','--no-auto-update','--disable-builtin-mcps','--no-custom-instructions']}},rpcTimeoutMs:20000});
try{
 await manager.ready;
 for(const engine of ['agy','copilot']){
  if(engine==='copilot'&&byokFile){result.engines.push({engine,state:'subscription-configuration-review-required',reason:'Provider configuration file exists; contents were not read and CLI was not started'});continue;}
  try{
   const snapshot=await manager.prepare({...ownerIdentity,engine,dshSessionId:'official-initialize-'+randomUUID(),cwd});
   result.engines.push({engine,state:snapshot.state,acpSessionId:snapshot.acpSessionId??null,initialize:snapshot.initialize??null,modelId:snapshot.modelId??null,displayName:snapshot.displayName??null,models:snapshot.models,events:(snapshot.events??[]).filter(e=>e.type==='turn_error'||e.type==='disconnected').map(e=>({type:e.type,message:e.data.message}))});
  }catch(error){result.engines.push({engine,state:'probe-error',message:String(error.message).slice(0,600)});}
 }
}finally{await manager.close();}
const file=join(root,'official-probe.json');await writeFile(file,JSON.stringify(result,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(result,null,2));
