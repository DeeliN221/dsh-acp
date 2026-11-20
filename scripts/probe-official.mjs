import {CopilotManager} from '../src/manager.mjs';
import {resolve} from 'node:path';
import {writeFile,mkdir} from 'node:fs/promises';
const root=resolve('.runtime');
const m=new CopilotManager({workspaceRoot:resolve(root,'official-workspaces'),stateDir:resolve(root,'official-state'),executable:resolve(root,'copilot-cli/node_modules/.bin/copilot'),args:['--acp','--stdio','--no-auto-update','--disable-builtin-mcps','--no-custom-instructions','--log-level','none']});
const evidence={at:new Date().toISOString(),cliVersion:'1.0.114',transport:'stdio',subscription:'not verified',initialize:null,sessionNew:null};
try{const s=await m.create();evidence.initialize=s.initialize;evidence.sessionNew={id:s.id,acpSessionId:s.acpSessionId,models:s.models};console.log(JSON.stringify(evidence));}catch(e){const s=[...m.sessions.values()].at(-1);evidence.initialize=s?.initialize;evidence.error=e.message;console.log(JSON.stringify(evidence));}finally{await m.close();await mkdir(resolve('evidence'),{recursive:true});await writeFile(resolve('evidence/official-probe.json'),JSON.stringify(evidence,null,2)+'\n');}
