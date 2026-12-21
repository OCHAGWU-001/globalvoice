const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const L=require('../logic.js');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
test('only own local dataset request can be deleted',()=>{
 assert.equal(L.canDeleteLocalRequest({id:'req-1',owner:'9JA360'},'9JA360'),true);
 assert.equal(L.canDeleteLocalRequest({id:'gv1',owner:'9JA360'},'9JA360'),false);
 assert.equal(L.canDeleteLocalRequest({id:'req-1',owner:'other'},'9JA360'),false);
});
test('local requests persist with delete control and no-refund warning',()=>{assert.match(app,/gv_requests/);assert.match(app,/data-delete-request/);assert.match(app,/does not refund or cancel any Pi payment/);});
