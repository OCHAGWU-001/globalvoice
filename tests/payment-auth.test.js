const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');

test('dataset funding re-authenticates when Pi is present but token is missing',()=>{
  assert.match(app,/async function ensurePiAuth\(\)/);
  assert.match(app,/window\.Pi\.authenticate\(\['username','payments'\]/);
  assert.match(app,/if\(accessToken && user\) return true;/);
});

test('demo dataset path is only for outside Pi Browser',()=>{
  assert.doesNotMatch(app,/DEMO \|\| !user/);
  assert.match(app,/if \(!inPiBrowser\)\{[\s\S]*?DEMO: dataset request/);
});

test('auth failure blocks dataset funding instead of simulating',()=>{
  assert.match(app,/if \(!await ensurePiAuth\(\)\)\{[\s\S]*?Nothing was posted or charged/);
});

test('funded message waits for server completion, cancel/error reject',()=>{
  assert.match(app,/await fundDataset\(amount, f, requestId\);[\s\S]*?Dataset funded with Pi/);
  assert.match(app,/onReadyForServerCompletion:[\s\S]*?settle\(resolve,\{ok:true,paymentId:id,txid,amount/);
  assert.match(app,/onCancel: id => \{ if\(txidSeen\)/);
  assert.match(app,/paymentPost\('\/api\/payments\/approve'/);
});
