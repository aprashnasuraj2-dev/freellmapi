import test from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmark, compareReports, validateOptions } from './qualify-agent-endurance.mjs';

const options={base:'http://127.0.0.1:31416',key:'fixture',model:'auto',policy:'local-only',protocol:'messages',turns:100,durationMs:0,timeoutMs:1000,maxHistoryChars:200000,label:'fixture'};
function fixture(protocol) {
  let calls=0;
  return { get calls(){return calls}, async fetch(url,init){
    calls++;
    assert.equal(init.redirect,'manual');
    assert.equal(init.headers['X-FreeLLM-Routing-Policy'],'local-only');
    const body=JSON.parse(init.body);
    const messages=body.messages??body.input;
    assert.equal(messages.length,2*calls);
    let counter=0;
    for(const message of messages) {
      if(message.role==='user') {
        const match=message.content.match(/change counter by (-?\d+)/);
        if(match)counter+=Number(match[1]);
      }
    }
    const answer=JSON.stringify({marker:'qualification-fixture-8173',counter});
    const out=protocol==='messages'?{content:[{type:'text',text:answer}]}:protocol==='responses'?{output:[{content:[{type:'output_text',text:answer}]}]}:{choices:[{message:{content:answer}}]};
    return new Response(JSON.stringify(out),{headers:{'X-FreeLLM-Routing-Policy':'local-only','X-Routed-Via':'fixture'}});
  }};
}
for(const protocol of ['messages','chat','responses'])test('100-turn '+protocol+' history and scoring',async()=>{
  const f=fixture(protocol);
  const result=await runBenchmark({...options,protocol},f.fetch);
  assert.equal(f.calls,100);
  assert.equal(result.attempted,100);
  assert.equal(result.correct,100);
  assert.equal(result.stopReason,'turn_limit');
  assert.equal(JSON.stringify(result).includes('fixture-not-a-real-key'),false);
  assert.equal(compareReports(result,result).throughputRatio,1);
});
test('stops on missing policy confirmation, never retries',async()=>{
  let calls=0;
  const result=await runBenchmark(options,async()=>{calls++;return new Response('{}')});
  assert.equal(calls,1);
  assert.equal(result.stopReason,'policy_not_confirmed');
  assert.equal(result.correct,0);
});
test('incorrect output is retained rather than replaced with expected output',async()=>{
  let calls=0;
  const result=await runBenchmark({...options,turns:2},async(_url,init)=>{
    calls++;
    const messages=JSON.parse(init.body).messages;
    if(calls===2)assert.equal(messages[2].content,'wrong');
    return new Response(JSON.stringify({content:[{type:'text',text:'wrong'}]}),{headers:{'X-FreeLLM-Routing-Policy':'local-only'}});
  });
  assert.equal(result.correct,0);
  assert.equal(result.attempted,2);
});
test('rejects external addresses, unqualified policies and mismatched comparisons',async()=>{
  assert.throws(()=>validateOptions({...options,base:'https://example.invalid'}));
  assert.throws(()=>validateOptions({...options,policy:'legacy'}));
  const a=await runBenchmark({...options,turns:1},fixture('messages').fetch);
  assert.throws(()=>compareReports(a,{...a,startedWith:{...a.startedWith,turns:2}}));
});
