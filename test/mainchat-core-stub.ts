export class Service { static init=Symbol('init'); declare ctx: unknown; constructor(ctx: unknown){this.ctx=ctx;} }
export class LlmAdapter {}
export const createScope=ctx=>({ctx,dispose:async()=>{}});
export const agentEvents=()=>({emit(){}});
export const installModelSelection=()=>{};
// The Host appends through whichever @deepseek-ai/dsh-session copy the plugin
// resolved; `failPluginRecords` reproduces the cross-copy receiver rejection.
let pluginRecordFailure=null;
export const failPluginRecords=error=>{pluginRecordFailure=error;};
export const appendPluginRecord=(session,type,data)=>{if(pluginRecordFailure)throw pluginRecordFailure;return session.append(type,data);};
export const buildForkSeed=(events,lastSeq)=>[...events,{type:'session/end-seed',seq:lastSeq+1,time:Date.now(),data:{}}];
export class AssistantStreamAccumulator {
  declare chunks: Array<Record<string, unknown>>;
  constructor() { this.chunks = []; }
  push(value: Record<string, unknown>) { const copy = structuredClone(value); this.chunks.push({ type: 'chunk', ...copy }); return copy; }
  snapshot() { return structuredClone(this.chunks); }
}
/** One block the stub assembler has opened, in the shape `push` writes. */
interface AssembledBlock { type: string; text: string }
export class BlockAssembler {
  declare values: Map<number, AssembledBlock>;
  constructor() { this.values = new Map(); }
  push(chunk) {
    if (chunk.type === 'block-start') this.values.set(chunk.index, { type: chunk.blockType, text: '' });
    else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') this.values.get(chunk.index).text += chunk.text;
    else if (chunk.type === 'block-end') this.values.set(chunk.index, chunk.block);
  }
  blocks() { return [...this.values.values()]; }
  interruptedBlocks() { return this.blocks(); }
}
export const createAssistantMessage=x=>x;
export const createUserMessage=x=>({id:'user-'+Math.random().toString(36).slice(2),role:'user',...structuredClone(x)});
export const createToolResultMessage=x=>x;
