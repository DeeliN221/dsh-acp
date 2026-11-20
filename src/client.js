window.__ModuleLoader__.load({id:'dsh-copilot-acp',factory:(require)=>{
 const React=require('react'), h=React.createElement;
 const ID='dsh-copilot-acp',channel='/copilot-acp';
 const css=__CSS__;
 function Icon({size=18}){return h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.7,'aria-hidden':true},h('rect',{x:3,y:5,width:18,height:14,rx:4}),h('path',{d:'M7 10h3v4H7zM14 10h3v4h-3zM9 2v3m6-3v3'}));}
 function Panel({connection}){
  const [sessions,setSessions]=React.useState([]),[id,setId]=React.useState(''),[state,setState]=React.useState(null),[events,setEvents]=React.useState([]),[text,setText]=React.useState(''),[error,setError]=React.useState(''),[busy,setBusy]=React.useState(false),[connected,setConnected]=React.useState(false),[connectionError,setConnectionError]=React.useState('');
  const generation=React.useRef(0),selected=React.useRef(''),cursor=React.useRef(0),abort=React.useRef(null),log=React.useRef(null),wasNearBottom=React.useRef(true);
  const call=async(endpoint,payload,signal)=>{const result=await connection.rpc.call(channel,endpoint,payload,signal);if(!result.ok)throw new Error(result.error.message);return result.value;};
  const choose=next=>{generation.current++;selected.current=next;cursor.current=0;setEvents([]);setState(null);setId(next);};
  React.useEffect(()=>{let alive=true;let timer;const controller=new AbortController();abort.current=controller;
   const tick=async()=>{try{
    const rows=await call('list',{},controller.signal);if(!alive)return;setSessions(rows);setConnected(true);setConnectionError('');
    if(!selected.current&&rows.length)choose(rows.at(-1).id);
    const current=selected.current,version=generation.current;
    if(current){const snap=await call('snapshot',{id:current,after:cursor.current},controller.signal);if(!alive||selected.current!==current||generation.current!==version)return;
      setState(snap);if(snap.events.length){cursor.current=snap.seq;setEvents(prev=>[...prev,...snap.events]);}}
   }catch(e){if(alive){setConnected(false);setConnectionError(e.message);}}finally{if(alive)timer=setTimeout(tick,350);}};tick();return()=>{alive=false;clearTimeout(timer);controller.abort();};
  },[connection]);
  React.useEffect(()=>{if(wasNearBottom.current&&log.current)log.current.scrollTop=log.current.scrollHeight;},[events,state?.pending?.length]);
  const action=async(fn)=>{setBusy(true);setError('');try{await fn();}catch(e){setError(e.message);}finally{setBusy(false);}};
  const rows=[];for(const e of events){if(e.type==='user_message')rows.push({role:'你',text:e.data.text});else if(e.type==='session_update'){
   const u=e.data;if(u.sessionUpdate==='agent_message_chunk'&&u.content.type==='text'){if(rows.at(-1)?.role==='Copilot')rows.at(-1).text+=u.content.text;else rows.push({role:'Copilot',text:u.content.text});}
   else if(u.sessionUpdate==='tool_call'||u.sessionUpdate==='tool_call_update')rows.push({role:'工具',text:(u.title||u.toolCallId)+' · '+(u.status||'更新')});
  }else if(['turn_error','disconnected'].includes(e.type))rows.push({role:'状态',text:e.data.message});else if(e.type==='turn_finished')rows.push({role:'状态',text:'本轮结束 · '+e.data.stopReason});}
  const running=['running','cancelling'].includes(state?.state),canSend=connected&&state?.state==='idle'&&!busy;
  return h('section',{className:'copilot-acp','aria-label':'Copilot ACP 会话'},
   h('style',null,css),h('header',{className:'acp-header'},h('h2',null,'Copilot'),h('button',{type:'button',disabled:busy||!connected,onClick:()=>action(async()=>{const s=await call('create',{});choose(s.id);})},'新建会话')),
   h('div',{className:'acp-session'},state?.initialize?.agentInfo?.name?.includes('SYNTHETIC')?h('p',{role:'status'},'模拟 ACP 验证 · 非官方模型回复'):null,h('label',null,'会话',h('select',{value:id,onChange:e=>choose(e.target.value),'aria-label':'选择 Copilot 会话'},h('option',{value:''},'尚无会话'),...sessions.map(s=>h('option',{key:s.id,value:s.id},s.id.slice(0,8)+' · '+s.state)))),h('p',{role:'status'},connected?(state?.state||'已连接'):'连接中断 · 正在重接'),state?.acpSessionId?h('details',null,h('summary',null,'会话详情'),h('p',null,'ACP ID: '+state.acpSessionId),h('p',null,'模型: '+(state.models?.currentModelId||'服务端默认（未报告）')),h('p',null,'测试目录: '+state.cwd),h('p',null,'Host 重启后只读归档，不自动恢复。')):null),
   h('div',{className:'acp-log',ref:log,onScroll:e=>{const n=e.currentTarget;wasNearBottom.current=n.scrollHeight-n.scrollTop-n.clientHeight<70;}},rows.length?rows.map((r,i)=>h('article',{key:i,className:r.role==='工具'||r.role==='状态'?'acp-entry acp-meta':'acp-entry'},h('h3',null,r.role),h('p',null,r.text))):h('p',{className:'acp-empty'},'新建官方 Copilot 会话后发送消息。工具操作会在此请求你的允许或拒绝。')),
   ...(state?.pending||[]).map(p=>h('section',{key:p.requestId,className:'acp-permission','aria-label':'工具权限请求'},h('h3',null,'允许这次操作？'),h('p',null,p.toolCall.title||p.toolCall.toolCallId),h('pre',null,JSON.stringify(p.toolCall.rawInput??p.toolCall,null,2)),h('div',{className:'acp-actions'},h('button',{type:'button',disabled:busy||!connected,onClick:()=>action(()=>call('approve',{id,acpSessionId:state.acpSessionId,requestId:p.requestId,turnId:p.turnId,optionId:p.options.find(o=>o.kind==='reject_once')?.optionId??null}))},'拒绝本次'),...p.options.filter(o=>o.kind==='allow_once').map(o=>h('button',{key:o.optionId,type:'button',disabled:busy||!connected,onClick:()=>action(()=>call('approve',{id,acpSessionId:state.acpSessionId,requestId:p.requestId,turnId:p.turnId,optionId:o.optionId}))},'允许本次'))))),
   (error||connectionError)?h('p',{role:'alert',className:'acp-error'},error||connectionError):null,
   h('form',{className:'acp-compose',onSubmit:e=>{e.preventDefault();if(!canSend||!text.trim())return;action(async()=>{await call('prompt',{id,text});setText('');});}},h('label',null,'消息',h('textarea',{value:text,onChange:e=>setText(e.target.value),rows:3,maxLength:32000,disabled:!connected||!id,placeholder:'向 Copilot 发送消息…'})),h('div',{className:'acp-actions'},h('button',{type:'submit',disabled:!canSend||!text.trim()},'发送'),h('button',{type:'button',disabled:!connected||!running||busy,onClick:()=>action(()=>call('cancel',{id}))},'取消任务'),h('button',{type:'button',disabled:!connected||!id||busy||state?.state==='archived',onClick:()=>action(()=>call('close',{id}))},'关闭会话'))));
 }
 function apply(ctx){
  ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:ID,inject:()=>({connection:ctx.connection})},Panel));
  ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id:ID,order:9,label:()=> 'Copilot'},Icon));
 }
 return {name:ID,inject:['slots','layout','connection'],apply};
}});
