import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';

export function validateOptions(o) {
  const url = new URL(o.base);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Use a numeric loopback HTTP gateway base with an explicit port, no path.');
  if (!['local-only','free-only'].includes(o.policy)) throw Error('A restrictive policy is required.');
  if (!['chat','messages','responses'].includes(o.protocol)) throw Error('Unknown protocol.');
  for (const [name, value, max] of [['turns', o.turns, 10000], ['durationMs', o.durationMs, 14400000], ['timeoutMs', o.timeoutMs, 600000], ['maxHistoryChars', o.maxHistoryChars, 1000000]]) {
    if (!Number.isSafeInteger(value) || value < (name === 'durationMs' ? 0 : 1) || value > max) throw Error('Invalid ' + name);
  }
  if (typeof o.key !== 'string' || !o.key || !o.model) throw Error('Set FREEAPI_BENCH_KEY and an explicit benchmark model.');
  return url.origin;
}
const percentile = (xs, p) => xs.length ? [...xs].sort((a,b)=>a-b)[Math.ceil(xs.length*p)-1] : null;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Deterministic stateful task: recall an initial project marker, apply each
// requested delta, and return exact JSON. Retain real replies, including wrong
// ones, so the next turn actually tests continuity rather than oracle replay.
export async function runBenchmark(o, transport = fetch) {
  const base = validateOptions(o);
  const marker = 'qualification-fixture-8173';
  const start = performance.now();
  const history = [{ role:'user', content:'Benchmark task. Remember project marker ' + marker + '. Initial counter = 0. Each new instruction changes the running counter by its delta. Reply ONLY with JSON containing marker and counter, no commentary.' }];
  const results = [];
  let counter = 0;
  let stopReason = 'turn_limit';
  for (let i=0; i<o.turns; i++) {
    const elapsed = performance.now()-start;
    if (o.durationMs && elapsed >= o.durationMs) { stopReason='duration_limit'; break; }
    const delta = i%3===0 ? -2 : (i%5)+1;
    counter += delta;
    const prompt = { role:'user', content:'Turn '+(i+1)+': change counter by '+delta+'. Return the remembered marker and new counter as JSON.' };
    const messages = [...history, prompt];
    if (JSON.stringify(messages).length > o.maxHistoryChars) { stopReason='context_limit'; break; }
    const common = { model:o.model };
    const body = o.protocol==='messages' ? { ...common, messages, max_tokens:128 }
      : o.protocol==='responses' ? { ...common, input:messages, max_output_tokens:128 }
      : { ...common, messages, max_tokens:128, temperature:0 };
    const path = o.protocol==='messages' ? '/v1/messages' : o.protocol==='responses' ? '/v1/responses' : '/v1/chat/completions';
    const began = performance.now();
    const timeout = Math.max(1, Math.floor(Math.min(o.timeoutMs, o.durationMs ? o.durationMs-elapsed : o.timeoutMs)));
    let record = { turn:i+1, latencyMs:0, status:0, correct:false, route:null, error:null };
    try {
      const response = await transport(base+path, { method:'POST', redirect:'manual', signal:AbortSignal.timeout(timeout),
        headers:{ Authorization:'Bearer '+o.key, 'Content-Type':'application/json', 'X-FreeLLM-Routing-Policy':o.policy, 'X-FreeLLM-Cache':'off' }, body:JSON.stringify(body) });
      record.status=response.status;
      record.route=response.headers.get('X-Routed-Via');
      if (response.headers.get('X-FreeLLM-Routing-Policy')!==o.policy) {
        await response.body?.cancel().catch(()=>{});
        record.error='policy_not_confirmed';
        stopReason='policy_not_confirmed';
      } else if (!response.ok) {
        await response.body?.cancel().catch(()=>{});
        record.error='http_error';
      } else {
        const data=await response.json();
        const answer=o.protocol==='messages' ? data.content?.filter(x=>x.type==='text').map(x=>x.text).join('')
          : o.protocol==='responses' ? data.output_text ?? data.output?.flatMap(x=>x.content??[]).filter(x=>x.type==='output_text').map(x=>x.text).join('')
          : data.choices?.[0]?.message?.content;
        if (typeof answer==='string' && answer.length<=16000) {
          history.push(prompt,{role:'assistant',content:answer});
          try { const parsed=JSON.parse(answer); record.correct=parsed.marker===marker && parsed.counter===counter; } catch {}
          if (!record.correct) record.error='incorrect_state';
        } else record.error='invalid_response';
      }
    } catch { record.error='transport_or_timeout'; }
    record.latencyMs=Math.round(performance.now()-began);
    results.push(record);
    // On missing turn, never silently invent an assistant response or advance
    // the task. The run ends with an explicit failure for comparison.
    if (record.error && record.error!=='incorrect_state') { if(stopReason!=='policy_not_confirmed')stopReason='request_failure'; break; }
    if (o.paceMs && i+1<o.turns) await sleep(Math.min(o.paceMs, o.durationMs ? Math.max(0,o.durationMs-(performance.now()-start)) : o.paceMs));
  }
  const latency=results.filter(r=>r.status===200).map(r=>r.latencyMs);
  const correct=results.filter(r=>r.correct).length;
  return { schema:1, label:o.label, startedWith:{ protocol:o.protocol, policy:o.policy, model:o.model, turns:o.turns, durationMs:o.durationMs, timeoutMs:o.timeoutMs, maxHistoryChars:o.maxHistoryChars, paceMs:o.paceMs??0 },
    elapsedMs:Math.round(performance.now()-start), attempted:results.length, correct, stopReason,
    latencyMs:{ p50:percentile(latency,.5), p95:percentile(latency,.95) }, results };
}

export function compareReports(baseline, candidate) {
  const comparable=JSON.stringify(baseline.startedWith)===JSON.stringify(candidate.startedWith);
  if (!comparable) throw Error('Workloads differ; comparison is invalid.');
  const a=baseline.correct/(Math.max(1,baseline.elapsedMs)/3600000), b=candidate.correct/(Math.max(1,candidate.elapsedMs)/3600000);
  return { baselineCorrect:baseline.correct, candidateCorrect:candidate.correct, baselineCorrectPerHour:a, candidateCorrectPerHour:b,
    throughputRatio:a>0?b/a:null, equalCompletedTurns:baseline.attempted===candidate.attempted, baselineStop:baseline.stopReason, candidateStop:candidate.stopReason };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const env=process.env;
  if (env.FREEAPI_BENCH_ACK!=='verified-restricted-gateway') throw Error('Verify your gateway supports and enforces the selected policy before running. Set FREEAPI_BENCH_ACK=verified-restricted-gateway.');
  const report=await runBenchmark({ base:env.FREEAPI_BENCH_BASE??'http://127.0.0.1:31416', key:env.FREEAPI_BENCH_KEY,
    model:env.FREEAPI_BENCH_MODEL??'auto', protocol:env.FREEAPI_BENCH_PROTOCOL??'messages', policy:env.FREEAPI_BENCH_POLICY??'local-only',
    turns:Number(env.FREEAPI_BENCH_TURNS??100), durationMs:Number(env.FREEAPI_BENCH_DURATION_MS??0), timeoutMs:Number(env.FREEAPI_BENCH_TIMEOUT_MS??180000),
    maxHistoryChars:Number(env.FREEAPI_BENCH_HISTORY_CHARS??200000), paceMs:Math.min(60000,Math.max(0,Number(env.FREEAPI_BENCH_PACE_MS??0)||0)), label:env.FREEAPI_BENCH_LABEL??'candidate' });
  const file=env.FREEAPI_BENCH_REPORT??'endurance-report.json';
  await writeFile(file,JSON.stringify(report,null,2)+'\n',{ flag:'wx',mode:0o600 });
  console.log(JSON.stringify({file,attempted:report.attempted,correct:report.correct,stopReason:report.stopReason,latencyMs:report.latencyMs}));
  if(report.stopReason==='policy_not_confirmed'||report.correct!==report.attempted||!report.attempted||report.stopReason==='request_failure')process.exitCode=1;
}
