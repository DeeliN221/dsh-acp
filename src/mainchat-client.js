window.__ModuleLoader__.load({id:'dsh-copilot-acp',factory:(require)=>{
  const React=require('react'),h=React.createElement;
  const location=context=>context.start?.location??context.matches[0]?.location??{kind:'unresolved'};
  const node=(context,kind,data)=>({key:context.key,kind,id:context.id,target:'chat',anchorSeq:data.seq,location:location(context),visibility:'visible',data});
  const status={pending:'等待审批',in_progress:'正在执行',completed:'已完成',failed:'已拒绝或失败'};
  function Tool({node}) {
    const {update,engine}=node.data;
    const diffs=(update.content??[]).filter(c=>c.type==='diff');
    return h('section',{'aria-label':'工具状态',style:{paddingBlock:'8px',overflowWrap:'anywhere'}},
      h('details',null,h('summary',null,(update.title||'工具操作')+' · '+(status[update.status]||update.status||'状态更新')),
        h('p',null,'来源：'+(engine==='agy'?'Google Antigravity':'GitHub Copilot')),
        update.rawInput?h('pre',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}},JSON.stringify(update.rawInput,null,2)):null,
        ...diffs.map((d,i)=>h('div',{key:i},h('p',null,d.path||'文件变更'),d.oldText!==undefined?h('pre',null,d.oldText):null,h('pre',null,d.newText||'')))));
  }
  function Session({node}) {
    const d=node.data;
    return h('details',{style:{paddingBlock:'8px',overflowWrap:'anywhere'}},h('summary',null,'会话来源与恢复方式'),
      h('p',null,'来源：'+(d.engine==='agy'?'Google Antigravity · Gemini':'GitHub Copilot · Claude')),
      h('p',null,'运行设备：'+d.device),h('p',null,'工作目录：'+d.cwd),h('p',null,'外部会话：'+d.externalSessionId),
      h('p',null,'刷新重接当前回合。归档将释放外部会话；归档或 Host 重启后仅可读取历史，请新建会话。'),
      d.sourceSessionId?h('p',null,'从另一个会话建立；原引擎的隐藏上下文未迁移。'):null);
  }
  function apply(ctx) {
    ctx.uiConversation.events.register({kind:'acp-tool',target:'chat',
      match:event=>event.type==='plugin:acp/tool'&&event.data?.update?.toolCallId?{id:event.data.turn+':'+event.data.update.toolCallId,role:'start'}:null,
      start:(_context,match)=>({...match.event.data,seq:match.event.seq,time:match.event.time}),
      update:(context,match)=>({...context.state,...match.event.data,seq:context.state.seq,update:{...context.state.update,...match.event.data.update}}),
      buildViewNode:context=>context.state?node(context,'acp-tool',context.state):null,
    });
    ctx.uiConversation.events.register({kind:'acp-session',target:'chat',
      match:event=>event.type==='plugin:acp/session-bound'?{id:'binding',role:'start'}:null,
      start:(_context,match)=>({...match.event.data,seq:match.event.seq,time:match.event.time}),update:context=>context.state,
      buildViewNode:context=>context.state?node(context,'acp-session',context.state):null,
    });
    ctx.slots.inject('conversation.chat.node',function*(){
      yield ctx.slots.register({name:'conversation.chat.node',key:'acp-tool'},Tool);
      yield ctx.slots.register({name:'conversation.chat.node',key:'acp-session'},Session);
    });
  }
  return {name:'dsh-unified-acp',inject:['slots','uiConversation'],apply};
}});
