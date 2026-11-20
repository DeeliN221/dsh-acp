// Reuse the installed native remote bridge for bounded read-only session pages. No credentials are returned.
import {createRemoteBridge} from '/data/dsh/plugins/dsh-task-center/modules/supervisor/remote.mjs';
const bridge=createRemoteBridge({remoteMachines:[{id:'mac',sshHost:'mac',port:3080,dshHome:'/Users/xbugs/.dsh',workspaceRoots:['/Users/xbugs/projects'],transport:'ssh',readOnly:true}],remoteTimeoutMs:40000});
const page=await bridge.history('mac','session-0969b8a2-c09f-5215-85fc-f44bb3d3b8c0',{maxMessages:8});
const messages=page.records.filter(x=>x.event?.type==='assistant/message').map(x=>({seq:x.event.seq,text:x.event.data?.message?.content?.filter(c=>c.type==='text').map(c=>c.text).join('')})).filter(x=>x.text);
console.log(JSON.stringify({cursor:page.cursor,hasMore:page.hasMore,events:page.records.map(x=>({seq:x.event?.seq,type:x.event?.type,reason:x.event?.type==='turn/end'?x.event.data?.reason:undefined})),messages},null,2));
