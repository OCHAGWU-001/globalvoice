const test=require('node:test');const assert=require('node:assert');
const L=require('../logic.js');
test('production hostname stays Mainnet (sandbox false)',()=>{assert.strictEqual(L.isSandboxHost('globalvoice-ten.vercel.app',''),false);});
test('sandbox/staging hostnames are Testnet',()=>{
  assert.strictEqual(L.isSandboxHost('globalvoice-ten-sandbox.vercel.app',''),true);
  assert.strictEqual(L.isSandboxHost('app-git-staging-user.vercel.app',''),true);
});
test('localhost and ?sandbox are Testnet',()=>{
  assert.strictEqual(L.isSandboxHost('localhost',''),true);
  assert.strictEqual(L.isSandboxHost('globalvoice-ten.vercel.app','?sandbox'),true);
  assert.strictEqual(L.isSandboxHost('globalvoice-ten.vercel.app','?tag=FI-ABC234'),false);
});

test('network switcher links separate Mainnet/Testnet apps',()=>{
  const t=L.networkSwitcher(true);assert.strictEqual(t.network,'Testnet');assert.strictEqual(t.href,'https://globalvoiceforpi1480.pinet.com');assert.match(t.label,/free test Pi/);assert.match(t.signInLabel,/Testnet/);
  const m=L.networkSwitcher(false);assert.strictEqual(m.network,'Mainnet');assert.strictEqual(m.href,'https://globalvoiceforpi3410.pinet.com');assert.match(m.label,/real Pi/);assert.match(m.signInLabel,/Mainnet/);
});

test('exact PiNet domains map to their network (Testnet has no sandbox substring)',()=>{
  assert.strictEqual(L.isSandboxHost('globalvoiceforpi3410.pinet.com',''),true);
  assert.strictEqual(L.isSandboxHost('globalvoiceforpi1480.pinet.com',''),false);
  assert.strictEqual(L.isSandboxHost('globalvoiceforpi1480.pinet.com','?sandbox'),false);
  assert.strictEqual(L.isSandboxHost('globalvoice-sandbox.vercel.app',''),true);
});
test('Pi Browser detection uses PiNet ancestor/referrer, not window.Pi presence',()=>{
  assert.strictEqual(L.detectPiBrowserContext({hostname:'globalvoice-sandbox.vercel.app',ancestorOrigins:['https://globalvoiceforpi3410.pinet.com']}),true);
  assert.strictEqual(L.detectPiBrowserContext({hostname:'globalvoice-sandbox.vercel.app',referrer:'https://globalvoiceforpi3410.pinet.com/'}),true);
  assert.strictEqual(L.detectPiBrowserContext({hostname:'globalvoice-sandbox.vercel.app',userAgent:'Mozilla/5.0 Chrome'}),false);
});
test('saved username is not signed in; web OAuth hidden inside Pi Browser',()=>{
  const saved=L.authUiState({savedUsername:'9JA360',inPiBrowser:true,sandbox:true});
  assert.match(saved.authLabel,/Saved @9JA360/);assert.match(saved.banner,/not signed in yet/);assert.strictEqual(saved.showWebSignIn,false);
  assert.strictEqual(L.authUiState({inPiBrowser:false,sandbox:false}).showWebSignIn,true);
  assert.strictEqual(L.networkSwitcher(true).target,'_top');
});
