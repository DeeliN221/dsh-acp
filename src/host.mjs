import { CopilotManager } from './manager.mjs';
export const name='dsh-copilot-acp';
export const inject=['connection','webServer'];
export function apply(ctx,config={}) {
 const manager=new CopilotManager(config);
 ctx.effect(()=>()=>manager.close());
 ctx.connection.rpc.handle('/copilot-acp',async(endpoint,payload,signal,peer)=>{
  try {
   if(peer?.principal?.kind!=='owner')return {ok:false,error:{code:'forbidden',message:'Owner browser access required',details:{}}};
   await manager.ready; const p=payload??{};let value;
   if(endpoint==='list')value=manager.snapshot();
   else if(endpoint==='create')value=await manager.create();
   else if(endpoint==='snapshot'){value=manager.snapshot(p.id);value={...value,events:value.events.filter(e=>e.seq>(Number(p.after)||0))};}
   else if(endpoint==='prompt')value=await manager.prompt(p.id,p.text);
   else if(endpoint==='approve')value=manager.approve(p);
   else if(endpoint==='cancel')value=await manager.cancel(p.id);
   else if(endpoint==='close')value=manager.closeSession(p.id);
   else throw new Error('Unknown endpoint');
   return {ok:true,value};
  }catch(e){return {ok:false,error:{code:'copilot-acp-error',message:String(e.message).slice(0,600),details:{}}};}
 });
}
