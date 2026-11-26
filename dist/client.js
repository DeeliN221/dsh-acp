window.__ModuleLoader__.load({id:'dsh-copilot-acp',factory:(require)=>{
  // Subscription turns publish native session events (assistant/message,
  // tool/call, tool/result, turn/end), so the existing main-chat renderers
  // already own every row. Registering another presentation node here would
  // duplicate them and expose engine-specific labels; this plugin therefore
  // contributes no client view.
  function apply(_ctx) {
    void _ctx;
  }
  return {name:'dsh-unified-acp',inject:[],apply};
}});
