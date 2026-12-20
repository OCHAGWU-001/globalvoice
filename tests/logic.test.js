const test=require('node:test'); const assert=require('node:assert');
const L=require('../logic.js');
const tasks=[{title:'Pidgin market chat',prompt:'Talk price',language:'Nigerian Pidgin',type:'Market & prices',region:'Lagos',status:'open'},
{title:'Hausa numbers',prompt:'Count',language:'Hausa',type:'Numbers & dates',region:'Kano',status:'open'}];
const goodConsent={age18:true,ownVoice:true,noCloningUnderstood:true,deletionUnderstood:true,tier:'asr'};
test('filters by language/type/search',()=>{
  assert.equal(L.filterTasks(tasks,{language:'Hausa'}).length,1);
  assert.equal(L.filterTasks(tasks,{type:'Market & prices'}).length,1);
  assert.equal(L.filterTasks(tasks,{query:'lagos'}).length,1);
  assert.equal(L.filterTasks(tasks,{language:'All languages'}).length,2);
});
test('consent must be explicit and purpose-specific',()=>{
  assert.equal(L.validateConsent(goodConsent).ok,true);
  assert.equal(L.validateConsent({...goodConsent,age18:false}).ok,false);
  assert.equal(L.validateConsent({...goodConsent,tier:'cloning'}).ok,false);
  assert.equal(L.validateConsent({}).ok,false);
});
test('sample validation',()=>{
  assert.equal(L.validateSample({language:'Yorùbá',type:'Read a sentence',seconds:20,consent:goodConsent}).ok,true);
  assert.equal(L.validateSample({language:'Yorùbá',type:'Read a sentence',seconds:1,consent:goodConsent}).ok,false);
});
test('dataset request blocks impersonation/cloning and requires buyer promises',()=>{
  const base={title:'Pidgin everyday speech',description:'Natural conversational clips for speech recognition training please',language:'Nigerian Pidgin',type:'Everyday chat',tier:'asr',clips:1000,payPerClip:0.2,noIdentify:true,noCloning:true};
  assert.equal(L.validateRequest(base).ok,true);
  assert.equal(L.validateRequest({...base,description:'Clone a celebrity voice for our adverts and impersonate him'}).ok,false);
  assert.equal(L.validateRequest({...base,noCloning:false}).ok,false);
  assert.equal(L.validateRequest({...base,noIdentify:false}).ok,false);
});
test('cost includes 5% fee, payout is full clip pay',()=>{
  assert.equal(L.datasetCost(1000,0.2),210);
  assert.equal(L.contributorPayout(0.2),0.2);
});
test('reputation and transitions',()=>{
  assert.equal(L.reputation(0,0,0).level,'New Pioneer');
  assert.ok(L.reputation(40,100,20).score>=80);
  assert.equal(L.canTransition('open','recorded'),true);
  assert.equal(L.canTransition('open','paid'),false);
  assert.equal(L.canTransition('approved','paid'),true);
});
