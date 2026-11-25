import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
test('main chat removes the fixed session explanation while preserving tool disclosure',async()=>{
 let plugin;const specs=[],slots=[];
 const React={createElement:(tag,props,...children)=>({tag,props,children})};
 vm.runInNewContext(await readFile(new URL('../src/mainchat-client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load({factory}){plugin=factory(name=>{assert.equal(name,'react');return React;});}}}});
 plugin.apply({uiConversation:{events:{register:spec=>specs.push(spec)}},slots:{inject(_name,factory){[...factory()];},register(spec,component){slots.push({spec,component});}}});
 assert.deepEqual(specs.map(s=>s.kind),['acp-tool']);assert.deepEqual(slots.map(s=>s.spec.key),['acp-tool']);
 const tree=slots[0].component({node:{data:{engine:'copilot',update:{title:'Write',status:'pending',rawInput:{path:'/work/a'},content:[{type:'diff',path:'/work/a',oldText:'',newText:'hello'}]}}}});
 const json=JSON.stringify(tree);assert(json.includes('等待审批'));assert(json.includes('GitHub Copilot'));assert(json.includes('/work/a'));assert(json.includes('hello'));
 assert(!/会话来源与恢复方式|外部会话|Host|CLI|ACP/.test(json));
});
