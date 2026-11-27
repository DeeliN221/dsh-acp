import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
test('main chat client relies on native session events without registering duplicate acp-tool nodes',async()=>{
 let plugin;const specs=[],slots=[];
 vm.runInNewContext(await readFile(new URL('../src/mainchat-client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load({factory}){plugin=factory(()=>{throw new Error('no client deps required');});}}}});
 assert.equal(plugin.name,'dsh-unified-acp');
 assert.deepEqual([...plugin.inject],[]);
 plugin.apply({uiConversation:{events:{register:spec=>specs.push(spec)}},slots:{inject(_name,factory){[...factory()];},register(spec,component){slots.push({spec,component});}}});
 assert.deepEqual(specs,[]);
 assert.deepEqual(slots,[]);
});
