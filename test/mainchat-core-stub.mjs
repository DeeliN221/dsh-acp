export class Service { static init=Symbol('init'); constructor(ctx){this.ctx=ctx;} }
export class LlmAdapter {}
export const createScope=ctx=>({ctx,dispose:async()=>{}});
export const agentEvents=()=>({emit(){}});
export const appendPluginRecord=(session,type,data)=>session.append(type,data);
export const buildForkSeed=(events,lastSeq)=>[...events,{type:'session/end-seed',seq:lastSeq+1,time:Date.now(),data:{}}];
export class AssistantStreamAccumulator {}
export class BlockAssembler {}
export const createAssistantMessage=x=>x;
export const createToolResultMessage=x=>x;
