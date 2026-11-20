import {createRemoteBridge} from '/data/dsh/plugins/dsh-task-center/modules/supervisor/remote.mjs';
const b=createRemoteBridge({remoteMachines:[{id:'work',sshHost:'work',transport:'wsl',wslDistribution:'Ubuntu',port:3080,dshHome:'/home/zzl/.dsh',workspaceRoots:['/home/zzl/projects'],readOnly:true}],remoteTimeoutMs:30000});
const state=await b.status('work','session-eb4d632d-5173-50ed-849a-a7218b4e72a2');
const inbox=state.session?.projections?.values?.inbox??{};const inboxHasWebRequirement=JSON.stringify(inbox).includes('正式网页验收包');
const page=await b.history('work','session-eb4d632d-5173-50ed-849a-a7218b4e72a2',{maxMessages:10});
const text=e=>(e.data?.message?.content??[]).filter(c=>c.type==='text').map(c=>c.text).join('');
console.log(JSON.stringify({running:state.session?.running,model:state.session?.projections?.values?.modelSelection?.next,inboxHasWebRequirement,cursor:page.cursor,hasMore:page.hasMore,events:page.records.map(x=>({seq:x.event?.seq,type:x.event?.type})),webFollowUpDelivered:page.records.some(x=>x.event?.type==='user/message'&&text(x.event).includes('正式网页验收包')),messages:page.records.filter(x=>x.event?.type==='assistant/message').map(x=>({seq:x.event.seq,text:text(x.event)})).filter(x=>x.text)},null,2));
