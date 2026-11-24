export class Service { static init=Symbol('init'); constructor(ctx){this.ctx=ctx;} }
export const createScope=ctx=>({ctx,dispose:async()=>{}});
export const agentEvents=()=>({emit(){}});
export const appendPluginRecord=(session,type,data)=>session.append(type,data);
export class AssistantStreamAccumulator {}
export class BlockAssembler {}
export const createAssistantMessage=x=>x;
