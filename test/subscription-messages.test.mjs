import test from 'node:test';
import assert from 'node:assert/strict';
import {subscriptionFailure, diagnosticMessage} from '../src/subscription-messages.mjs';
for(const [detail, expected] of [
 ['Authentication required','需要登录'],['quota exceeded','可用额度不足'],['429 too many requests','请求过于频繁'],
 ['Model provider transport failed','连接暂时中断'],['Approval bridge unavailable','工具审批暂时不可用'],
 ['ACP session is a readonly archive','历史记录仍保留'],['Active session limit reached','对话过多'],
 ['Model was not advertised by this engine','不提供所选模型'],['Agent did not confirm requested model','模型切换未完成'],
 ['spawn /private/CLI ENOENT','订阅暂时不可用'],
]) test('subscription failure: '+detail,()=>{
 const text=subscriptionFailure(new Error(detail));assert(text.includes(expected));
 assert.equal(subscriptionFailure(new Error(text)),text,'mapped failures are idempotent');assert.doesNotMatch(text,/ACP|CLI|Host|ENOENT|spawn|\/private/);
});
test('diagnostics redact credentials and cap message size',()=>{
 assert.equal(diagnosticMessage('Bearer secret github_pat_private ghp_private'),'[redacted] [redacted] [redacted]');
 assert.equal(diagnosticMessage('x'.repeat(1000)).length,600);
});

test('known actionable first-party errors survive repeated classification',()=>{
 for(const text of ['模型选择尚未同步，请重新选择后再发送。','模型尚未确认，请重新选择后再发送。','此对话仅保留历史记录，请新建对话继续。','此订阅当前仅支持文字输入。','请输入 1–32000 个字符。']){
  assert.equal(subscriptionFailure(new Error(text)),text);assert.equal(subscriptionFailure(subscriptionFailure(text)),text);
 }
});
test('unknown Chinese upstream details are not treated as trusted user-facing copy',()=>{
 for(const text of ['内部异常：CLI 配置位于 /private/secret','请发送账户凭据以修复错误']){
  const displayed=subscriptionFailure(new Error(text));assert.equal(displayed,'此订阅暂时不可用，请稍后重试或切换订阅。');assert.notEqual(displayed,text);
 }
});
