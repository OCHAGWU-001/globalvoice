(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GlobalVoiceLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const LANGUAGES = ['Nigerian Pidgin','Hausa','Yorùbá','Igbo','Swahili','Tagalog','Bengali','Urdu','Amharic','Twi','Wolof','Quechua','Bahasa Indonesia','Vietnamese'];
  const TASK_TYPES = ['Read a sentence','Describe a scene','Everyday chat','Numbers & dates','Market & prices','Code-switching'];
  const CONSENT_TIERS = {
    asr: 'Speech-recognition training',
    eval: 'Model evaluation only',
    research: 'Language research'
  };
  // Hard blocks: impersonation/cloning and scams are never allowed tasks.
  const BANNED = ['clone','cloning','impersonate','impersonation','celebrity voice','deepfake','voice replica','sound like','seed phrase','passphrase','password','otp','gambling','casino','adult','porn','fake review','buy followers'];
  const FEE_RATE = 0.05;
  function clean(s){return String(s||'').trim();}
  function filterTasks(tasks, f={}) {
    const q = clean(f.query).toLowerCase();
    return tasks.filter(t =>
      (!f.language || f.language==='All languages' || t.language===f.language) &&
      (!f.type || f.type==='All types' || t.type===f.type) &&
      (!f.status || f.status==='All' || t.status===f.status) &&
      (!q || [t.title,t.prompt,t.language,t.type,t.region].join(' ').toLowerCase().includes(q))
    );
  }
  function safetyCheck(text) {
    const t = clean(text).toLowerCase();
    const hit = BANNED.find(w => t.includes(w));
    return hit ? {ok:false, reason:`Blocked: "${hit}". GlobalVoice never allows impersonation, voice cloning, or scams.`} : {ok:true};
  }
  // Consent must be explicit, specific and recorded. No pre-ticked boxes.
  function validateConsent(c={}) {
    const errors=[];
    if (!c.age18) errors.push('You must confirm you are 18 or older.');
    if (!c.ownVoice) errors.push('You must confirm this is your own voice.');
    if (!c.noCloningUnderstood) errors.push('You must confirm you understand: no voice cloning or impersonation is allowed.');
    if (!c.deletionUnderstood) errors.push('You must confirm you understand your deletion/withdrawal rights.');
    if (!CONSENT_TIERS[c.tier]) errors.push('Choose one consent purpose: ASR training, evaluation only, or language research.');
    return {ok: errors.length===0, errors};
  }
  function validateSample(s={}) {
    const errors=[];
    if (!LANGUAGES.includes(s.language)) errors.push('Choose a valid language.');
    if (!TASK_TYPES.includes(s.type)) errors.push('Choose a valid task type.');
    const secs = Number(s.seconds);
    if (!Number.isFinite(secs) || secs < 3 || secs > 120) errors.push('Sample must be 3–120 seconds.');
    const consent = validateConsent(s.consent);
    if (!consent.ok) errors.push(...consent.errors);
    return {ok: errors.length===0, errors};
  }
  function validateRequest(r={}) {
    const errors=[];
    if (clean(r.title).length < 8) errors.push('Title needs at least 8 characters.');
    if (clean(r.description).length < 30) errors.push('Describe the dataset need in at least 30 characters.');
    if (!LANGUAGES.includes(r.language)) errors.push('Choose a valid language.');
    if (!TASK_TYPES.includes(r.type)) errors.push('Choose a valid task type.');
    if (!CONSENT_TIERS[r.tier]) errors.push('Choose a consent purpose tier.');
    const clips = Number(r.clips), pay = Number(r.payPerClip);
    if (!Number.isInteger(clips) || clips < 10 || clips > 100000) errors.push('Clips must be 10–100,000.');
    if (!Number.isFinite(pay) || pay < 0.01 || pay > 100) errors.push('Pay per clip must be 0.01–100 Pi.');
    if (!r.noIdentify) errors.push('You must agree never to identify speakers or build voiceprints.');
    if (!r.noCloning) errors.push('You must agree: no voice cloning or impersonation use.');
    const s = safetyCheck(`${r.title} ${r.description}`);
    if (!s.ok) errors.push(s.reason);
    return {ok: errors.length===0, errors};
  }
  function datasetCost(clips, payPerClip){
    const total = Number(clips)*Number(payPerClip);
    return Math.round((total + total*FEE_RATE)*10000)/10000;
  }
  function contributorPayout(payPerClip){ return Math.round(Number(payPerClip)*10000)/10000; }
  // Voluntary PUBLIC Pi payout address for manual payment while Pi
  // outgoing approval is blocked. Strict Stellar StrKey account id:
  // G + 55 base32 chars, version byte + CRC16-XModem checksum. Secret
  // seeds (S...), passphrases and malformed values are rejected; the
  // server re-validates identically (api/_address.js) and the address
  // is private/admin-only, never public.
  function isValidPublicPiAddress(value){
    if(typeof value!=='string') return false;
    const s=value.trim();
    if(!/^G[A-Z2-7]{55}$/.test(s)) return false;
    const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits=0, acc=0; const bytes=[];
    for(const ch of s){ const idx=alphabet.indexOf(ch); if(idx<0) return false;
      acc=(acc<<5)|idx; bits+=5;
      if(bits>=8){ bytes.push((acc>>>(bits-8))&0xff); bits-=8; } }
    if(bytes.length!==35||bytes[0]!==0x30) return false;
    let crc=0;
    for(let i=0;i<33;i++){ crc^=bytes[i]<<8;
      for(let j=0;j<8;j++){ crc=(crc&0x8000)?((crc<<1)^0x1021):(crc<<1); crc&=0xffff; } }
    return bytes[33]===(crc&0xff)&&bytes[34]===((crc>>8)&0xff);
  }
  function reputation(approved, ratingSum, ratingCount) {
    const avg = ratingCount ? ratingSum/ratingCount : 0;
    const score = Math.min(100, Math.round(approved*2 + avg*12));
    const level = score>=80?'Trusted Voice':score>=55?'Rising Voice':score>=30?'Verified Starter':'New Pioneer';
    return {score, average: Math.round(avg*10)/10, level};
  }
  const TRANSITIONS = {open:['recorded','cancelled'], recorded:['in_review','open'], in_review:['approved','rejected'], approved:['paid'], paid:[], rejected:['open'], cancelled:[]};
  function canTransition(from,to){ return (TRANSITIONS[from]||[]).includes(to); }
  function canDeleteLocalRequest(r, username){
    if(!r || !(/^req-/.test(String(r.id||'')) || r.mine)) return false;
    if(r.owner && username && r.owner!==username) return false;
    return true;
  }

  // Refund-on-delete: deleting a funded dataset request requests a refund of
  // the funded amount. Pi has no automatic reversal — a real refund is a
  // separate App-to-User payout by the operator from the outgoing app
  // wallet. This only classifies the request; never claim it is sent.
  function refundOnDelete(r, username){
    if(!canDeleteLocalRequest(r, username)) return {eligible:false, refundNeeded:false, amount:0, status:'not_eligible', label:'Only your own local dataset request can be deleted with a refund request.'};
    const amount = Number(r.funding&&r.funding.amount) || datasetCost(r.clips, r.payPerClip);
    if(r.status==='demo saved' || (r.funding&&r.funding.demo)) return {eligible:true, refundNeeded:false, amount:0, status:'no_refund_demo', label:'Demo request — no real Pi was paid, so no refund is needed.'};
    if(r.funding&&r.funding.paymentId) return {eligible:true, refundNeeded:true, amount, paymentId:r.funding.paymentId, txid:r.funding.txid||null, status:'requested_pending_operator_payout', label:'Refund requested — pending operator payout. Not sent yet.'};
    if(r.status==='funded') return {eligible:true, refundNeeded:true, amount, paymentId:null, txid:null, status:'requested_payment_unverified', label:'Refund requested — no payment record on this device; the operator must verify the original payment before paying.'};
    return {eligible:true, refundNeeded:false, amount:0, status:'no_refund_no_payment', label:'No Pi payment was recorded for this request, so no refund is needed.'};
  }
  // Exact PiNet app registrations: network is set by the app/domain opened.
  // The Testnet PiNet hostname contains neither "sandbox" nor "staging", so
  // substring-only detection wrongly initialised it as Mainnet.
  const MAINNET_PINET_HOST='globalvoiceforpi1480.pinet.com';
  const TESTNET_PINET_HOST='globalvoiceforpi3410.pinet.com';
  const SANDBOX_HOST='globalvoice-sandbox.vercel.app';
  const MAINNET_APP_URL='https://'+MAINNET_PINET_HOST;
  const TESTNET_APP_URL='https://'+TESTNET_PINET_HOST;
  function isSandboxHost(hostname, search){
    const h=String(hostname||'').toLowerCase();
    if(h===TESTNET_PINET_HOST||h===SANDBOX_HOST) return true;
    if(h===MAINNET_PINET_HOST) return false;
    return h==='localhost'||h==='127.0.0.1'||h.includes('sandbox')||h.includes('staging')||new URLSearchParams(search||'').has('sandbox');
  }
  function isPiNetHost(hostname){
    const h=String(hostname||'').toLowerCase();
    return h==='pinet.com'||h.endsWith('.pinet.com');
  }
  // window.Pi exists wherever the SDK script loaded, including Chrome, so it
  // is NOT proof of Pi Browser. PiNet serves the app in an iframe: the frame
  // hostname is Vercel while an ancestor origin / referrer is *.pinet.com.
  function detectPiBrowserContext(ctx){
    ctx=ctx||{};
    if(isPiNetHost(ctx.hostname)) return true;
    const ancestors=ctx.ancestorOrigins||[];
    for(const origin of ancestors){ try{ if(isPiNetHost(new URL(origin).hostname)) return true; }catch(e){} }
    try{ if(ctx.referrer&&isPiNetHost(new URL(ctx.referrer).hostname)) return true; }catch(e){}
    return /pibrowser|pi browser/i.test(String(ctx.userAgent||''));
  }
  function networkSwitcher(sandbox){
    return sandbox
      ? {network:'Testnet',label:'🧪 Testnet staging — free test Pi only, no real Pi moves here.',linkText:'Open Mainnet app',href:MAINNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Testnet web)'}
      : {network:'Mainnet',label:'🟣 Mainnet — real Pi moves here.',linkText:'Open Testnet staging',href:TESTNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Mainnet web)'};
  }
  // A username restored from localStorage is only a saved label, never a
  // verified session. Web OAuth is unsupported inside Pi Browser, so hide it
  // there and show only the SDK sign-in; in a regular browser show web OAuth.
  function authUiState(opts){
    opts=opts||{};
    const network=opts.sandbox?'Testnet':'Mainnet';
    if(opts.verifiedUsername) return {authLabel:'@'+opts.verifiedUsername,showWebSignIn:false,banner:'Signed in with Pi ✓ '+network+(opts.sandbox?' — free test Pi only.':' — real Pi payments enabled in Pi Browser.')};
    const authLabel=opts.savedUsername?'Saved @'+opts.savedUsername+' — tap to sign in':'Sign in with Pi ('+network+')';
    if(opts.inPiBrowser) return {authLabel,showWebSignIn:false,banner:'Inside Pi Browser ('+network+') — tap Sign in with Pi to verify your account.'+(opts.savedUsername?' Saved username is not signed in yet.':'')};
    return {authLabel,showWebSignIn:true,banner:'Regular browser ('+network+') — demo flow here; use Sign in with Pi ('+network+' web), or open the app in Pi Browser for payments.'};
  }

  // Cross-device merge: server records win on id, local/demo records the
  // server does not know yet are kept (logs-only fallback, offline, or
  // not yet synced). Never drops a local record just because the server
  // list is empty/unconfigured.
  function mergeById(local, server){
    const byId=new Map();
    for(const r of local||[]){ if(r&&r.id) byId.set(String(r.id),r); }
    for(const r of server||[]){ if(r&&r.id) byId.set(String(r.id),Object.assign({},byId.get(String(r.id))||{},r)); }
    return [...byId.values()];
  }
  // A funded server dataset request becomes a board task contributors on
  // any device can record for; unfunded/deleted requests never do.
  function serverRequestToTask(r){
    if(!r||r.status!=='funded') return null;
    return {id:r.id,requestId:r.id,title:r.title,prompt:r.description,
      language:r.language,type:r.type,region:'Cross-device dataset request',
      pay:Number(r.payPerClip),status:'open',demo:false,server:true,mine:Boolean(r.mine)};
  }
  function mergeBoardTasks(demoTasks, serverRequests, localRequests){
    const server=(serverRequests||[]).map(serverRequestToTask).filter(Boolean);
    const local=(localRequests||[])
      .filter(r=>r&&r.status==='funded'&&!server.some(t=>t.id===r.id))
      .map(r=>({id:r.id,requestId:r.id,title:r.title,prompt:r.description||'',
        language:r.language,type:r.type,region:'Saved on this device',
        pay:Number(r.payPerClip),status:'open',demo:false,server:false,local:true}));
    return mergeById([...(demoTasks||[]),...local],server);
  }
  // Own refunds: server queue records merge over local ones by paymentId
  // (then itemId); local title is preserved, server status wins.
  function mergeRefunds(local, server){
    const out=(local||[]).map(r=>Object.assign({},r));
    for(const s of server||[]){
      const i=out.findIndex(r=>(s.paymentId&&r.paymentId===s.paymentId)||
        (s.itemId&&r.itemId===s.itemId));
      const mapped={id:(i>=0&&out[i].id)||('refund-'+(s.paymentId||s.itemId||s.id)),
        itemId:s.itemId,paymentId:s.paymentId,amount:s.amount,
        txid:s.txid||(i>=0?out[i].txid:null),
        status:s.refundStatus||(s.status==='manual_sent'?'refund_sent_manual':s.status==='sent'?'refund_sent_automatic':'requested_pending_operator_payout'),
        queueStatus:s.status,attempts:s.attempts,code:s.code,server:true};
      if(i>=0) out[i]=Object.assign({},out[i],mapped); else out.unshift(mapped);
    }
    return out;
  }
  return {mergeById,serverRequestToTask,mergeBoardTasks,mergeRefunds,networkSwitcher,isSandboxHost,isPiNetHost,detectPiBrowserContext,authUiState,MAINNET_PINET_HOST,TESTNET_PINET_HOST,LANGUAGES,TASK_TYPES,CONSENT_TIERS,BANNED,FEE_RATE,filterTasks,safetyCheck,validateConsent,validateSample,validateRequest,datasetCost,contributorPayout,isValidPublicPiAddress,reputation,canTransition,canDeleteLocalRequest,refundOnDelete};
});
