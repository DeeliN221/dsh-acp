import test from 'node:test';
import assert from 'node:assert/strict';
import {subscriptionFailure, diagnosticMessage, causeExcerpt} from '../src/subscription-messages.mjs';
for(const [detail, expected] of [
 ['Authentication required','需要登录'],['quota exceeded','可用额度不足'],['429 too many requests','请求过于频繁'],
 ['Model provider transport failed','连接暂时中断'],['Approval bridge unavailable','工具审批暂时不可用'],
 ['ACP session is a readonly archive','历史记录仍保留'],['Active session limit reached','对话过多'],
 ['Model was not advertised by this engine','不提供所选模型'],['Agent did not confirm requested model','模型切换未完成'],
 ['Requested reasoning effort "max" is not offered by this engine','思考档位'],
]) test('subscription failure: '+detail,()=>{
 const text=subscriptionFailure(new Error(detail));assert(text.includes(expected));
 assert.equal(subscriptionFailure(new Error(text)),text,'mapped failures are idempotent');
 assert.doesNotMatch(text,/ACP|CLI|Host|ENOENT|spawn|\/private|engine/i);
});
test('diagnostics redact credentials and cap message size',()=>{
 assert.equal(diagnosticMessage('Bearer secret github_pat_private ghp_private'),'[已隐藏] [已隐藏] [已隐藏]');
 assert.equal(diagnosticMessage('token=abcdefghijklmnop'),'token=[已隐藏]');
 assert.equal(diagnosticMessage('x'.repeat(1000)).length,600);
});

test('known actionable first-party errors survive repeated classification',()=>{
 for(const text of ['模型选择尚未同步，请重新选择后再发送。','模型尚未确认，请重新选择后再发送。','此对话仅保留历史记录，请新建对话继续。','此订阅当前仅支持文字输入。','请输入 1–32000 个字符。']){
  assert.equal(subscriptionFailure(new Error(text)),text);assert.equal(subscriptionFailure(subscriptionFailure(text)),text);
 }
});
test('the last-resort copy carries a redacted first cause instead of hiding it',()=>{
 // The reported defect: every unclassified failure collapsed into one sentence,
 // so `setEffort is not a function` was indistinguishable from an engine outage.
 const text=subscriptionFailure(new Error('TypeError: manager.setEffort is not a function'));
 assert.match(text,/^此订阅暂时不可用/);
 assert.match(text,/原因：TypeError: manager\.setEffort is not a function/);
 assert.equal(subscriptionFailure(new Error(text)),text,'the last-resort form is idempotent');
 const secrets=subscriptionFailure(new Error('connect failed for /home/alice/secret/token.json with token=abcdefghijklmnop Bearer sekret'));
 assert.doesNotMatch(secrets,/\/home\/alice/);assert.doesNotMatch(secrets,/abcdefghijklmnop/);assert.doesNotMatch(secrets,/sekret/);
 assert.ok(secrets.includes('<路径>'),'an absolute path is not first-party copy');
});
test('cause excerpts stay one bounded line',()=>{
 assert.equal(causeExcerpt(''),'未知错误');
 assert.equal(causeExcerpt('a\n b\tc'),'a b c');
 assert.ok(causeExcerpt('x'.repeat(400)).length<=120);
 assert.equal(causeExcerpt('x'.repeat(400)).endsWith('…'),true);
});
