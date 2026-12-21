(function(){
  const L = window.GlobalVoiceLogic;
  const $ = id => document.getElementById(id);
  const sandbox=L.isSandboxHost(location.hostname,location.search);
  let inPiBrowser=L.detectPiBrowserContext({hostname:location.hostname,referrer:document.referrer,ancestorOrigins:Array.from(location.ancestorOrigins||[]),userAgent:navigator.userAgent});
  let authVerified=false;
  let savedUser=null; try{savedUser=JSON.parse(localStorage.getItem('gv_user')||'null');}catch(e){}
  let user = savedUser, accessToken = null, piInitPromise = null, currentTask = null, audioBlob = null, audioSeconds = 0;
  let myRequests = [];
  try{ myRequests = JSON.parse(localStorage.getItem('gv_requests')||'[]'); if(!Array.isArray(myRequests)) myRequests=[]; }catch(e){ myRequests=[]; }
  const esc = s => String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  // Local arrays are capped so a long-lived device profile cannot grow
  // localStorage/rendering without bound (server lists are capped too).
  const LOCAL_CAP = 200;
  const saveRequests = () => { myRequests = myRequests.slice(0, LOCAL_CAP); localStorage.setItem('gv_requests', JSON.stringify(myRequests)); };
  let refundRequests = [];
  try{ refundRequests = JSON.parse(localStorage.getItem('gv_refund_requests')||'[]'); if(!Array.isArray(refundRequests)) refundRequests=[]; }catch(e){ refundRequests=[]; }
  const saveRefunds = () => { refundRequests = refundRequests.slice(0, LOCAL_CAP); localStorage.setItem('gv_refund_requests', JSON.stringify(refundRequests)); };
  // Cross-device server records (api/_records.js). When the server store
  // is not configured/unreachable these stay empty and local/demo records
  // are the fallback — merging never drops a local record.
  let serverRequests=[], serverContributions=[], storeConfigured=false, boardTasks=[];
  let localContributions=[];
  try{ localContributions=JSON.parse(localStorage.getItem('gv_contributions')||'[]'); if(!Array.isArray(localContributions)) localContributions=[]; }catch(e){ localContributions=[]; }
  const saveLocalContributions=()=>{ localContributions=localContributions.slice(0,LOCAL_CAP); localStorage.setItem('gv_contributions',JSON.stringify(localContributions)); };
  async function apiFetch(path,opts){
    const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
    const timer=ctrl?setTimeout(()=>ctrl.abort(),10000):null;
    try{
      return await fetch(path,Object.assign({},opts||{},{headers:Object.assign({'Content-Type':'application/json'},accessToken?{Authorization:`Bearer ${accessToken}`}:{},(opts&&opts.headers)||{}),signal:ctrl?ctrl.signal:undefined}));
    } finally { if(timer) clearTimeout(timer); }
  }
  // Concurrent refresh triggers (sign-in sync, post-submit, approve)
  // share one in-flight refresh instead of tripling the API/Redis
  // reads; a refresh after the previous one finished runs normally.
  let fetchServerDataInFlight = null;
  function fetchServerData(){
    if(fetchServerDataInFlight) return fetchServerDataInFlight;
    fetchServerDataInFlight = fetchServerDataOnce().finally(()=>{ fetchServerDataInFlight=null; });
    return fetchServerDataInFlight;
  }
  async function fetchServerDataOnce(){
    try{
      const res=await apiFetch('/api/dataset-requests');
      if(res.ok){ const data=await res.json(); storeConfigured=Boolean(data.configured);
        serverRequests=Array.isArray(data.requests)?data.requests:[];
        const deletedIds=new Set(serverRequests.filter(r=>r.mine&&r.status==='deleted').map(r=>r.id));
        if(deletedIds.size) myRequests=myRequests.filter(r=>!deletedIds.has(r.id));
        const mine=serverRequests.filter(r=>r.mine&&r.status!=='deleted').map(r=>({id:r.id,title:r.title,description:r.description,language:r.language,type:r.type,tier:r.tier,clips:r.clips,payPerClip:r.payPerClip,owner:r.ownerUsername||user?.username||null,status:r.status,server:true,mine:true,funding:r.paymentId?{paymentId:r.paymentId,txid:r.txid,amount:r.amount}:null,created:r.createdAt}));
        myRequests=L.mergeById(myRequests,mine); saveRequests();
      }
    }catch(e){ /* local/demo fallback */ }
    if(accessToken){
      try{
        const res=await apiFetch('/api/contributions');
        if(res.ok){ const data=await res.json(); serverContributions=Array.isArray(data.contributions)?data.contributions:[]; }
      }catch(e){}
      try{
        const res=await apiFetch('/api/refunds');
        if(res.ok){ const data=await res.json();
          if(Array.isArray(data.refunds)&&data.refunds.length){ refundRequests=L.mergeRefunds(refundRequests,data.refunds); saveRefunds(); } }
      }catch(e){}
    }
    render(); renderMyRequests(); renderContributions();
  }
  let syncedLocal=false;
  async function syncLocalRecords(){
    if(syncedLocal||!accessToken) return; syncedLocal=true;
    // Bounded per sign-in so a large local backlog cannot burst the
    // API/Redis command budget; the rest sync on a later sign-in.
    for(const r of myRequests.filter(x=>x.status==='funded'&&x.funding&&x.funding.paymentId&&!x.server).slice(0,25)){
      try{ await apiFetch('/api/dataset-requests',{method:'POST',body:JSON.stringify({id:r.id,title:r.title,description:r.description||r.title,language:r.language,type:r.type,tier:r.tier||'asr',clips:r.clips,payPerClip:r.payPerClip,noIdentify:true,noCloning:true,paymentId:r.funding.paymentId})}); }catch(e){}
    }
    for(const c of localContributions.filter(x=>!x.server).slice(0,25)){
      try{ const res=await apiFetch('/api/contributions',{method:'POST',body:JSON.stringify(c.payload||c)});
        if(res.ok){ const data=await res.json(); if(data.stored){ c.server=true; } } }catch(e){}
    }
    saveLocalContributions();
    await fetchServerData();
  }
  function renderContributions(){
    let box=$('myContributions');
    if(!box){ box=document.createElement('div'); box.id='myContributions'; const anchor=$('myRequests')||$('reqForm'); anchor.after(box); }
    const all=L.mergeById(localContributions,serverContributions);
    if(!all.length){ box.innerHTML=''; return; }
    box.innerHTML='<h3>Contributions</h3>'+all.map(c=>{
      const label=c.status==='paid'&&c.payoutStatus==='manual_sent'?'Paid manually ✓':c.status==='paid'?'Paid ✓':c.status==='approved_payout_blocked'?'Approved — payout pending/blocked, not sent yet':c.status==='in_review'?'In review':esc(c.status||'saved');
      const approve=c.forMyRequest&&(c.status==='in_review'||c.status==='approved_payout_blocked')
        ?` <button class="btn small" data-approve-contribution="${esc(c.id)}">Approve &amp; pay contributor</button>`:'';
      return `<p class="muted">${c.mine?'Your clip':('Clip by @'+esc(c.contributorUsername||'contributor'))} · ${esc(c.language||'')} · ${esc(c.type||'')} · ${c.amount!=null?esc(c.amount)+' Pi · ':''}${label}${c.mine&&c.txid?' · tx '+esc(String(c.txid).slice(0,12))+'…':''}${approve}</p>`;
    }).join('');
  }
  document.addEventListener('click',async e=>{
    const b=e.target.closest&&e.target.closest('[data-approve-contribution]'); if(!b) return;
    b.disabled=true; b.textContent='Approving…';
    try{
      if(!await ensurePiAuthWithTimeout()){ refundNotice('Pi sign-in is required — payout not sent.'); return; }
      const res=await apiFetch('/api/contribution-approve',{method:'POST',body:JSON.stringify({contributionId:b.dataset.approveContribution})});
      const data=await res.json().catch(()=>({}));
      refundNotice(data.manualSent||data.paidManual?'Contribution already paid manually ✓ — automatic payout locked out, not sent again.':data.payoutSent?'Contribution approved — clip payout sent ✓':(data.note||data.error||'Payout pending/blocked — not sent yet. Approving again retries safely; it cannot double-pay.'));
      await fetchServerData();
    }catch(err){ refundNotice('Approve check failed — payout pending/blocked, not sent yet. Approving again retries safely; it cannot double-pay.'); }
    finally{ if(b.isConnected){ b.disabled=false; b.textContent='Approve & pay contributor'; } }
  });
  const REFUND_LABELS={requested_pending_operator_payout:'Refund approved — automatic payout pending outgoing wallet. Not sent yet.',refund_sent_automatic:'Refund sent automatically ✓',refund_sent_manual:'Refund paid manually ✓',requested_payment_unverified:'Refund requested — operator must verify the original payment first. Not sent yet.',no_refund_demo:'Demo — no real Pi paid, no refund needed.',no_refund_no_payment:'No Pi payment recorded, no refund needed.'};
  // Voluntary PUBLIC Pi payout address (manual payment fallback):
  // validated client-side (checksum) and again server-side; never
  // stored in localStorage, never logged. Empty = not volunteered.
  function voluntaryPayoutAddress(inputId){
    const el=$(inputId); const value=el?String(el.value||'').trim():'';
    if(!value) return {ok:true,address:null};
    if(!L.isValidPublicPiAddress(value)) return {ok:false,address:null,
      error:'That is not a valid public Pi address (G + 55 characters). Enter only your PUBLIC address starting with G — never a secret seed (S…), passphrase or password — or leave it empty.'};
    return {ok:true,address:value};
  }

// Refund requests must never hang the UI (Isaac, 21 Dec 2026: the
// "Approving…" button stuck forever). Every refund fetch and the Pi
// sign-in check before it time out after 20s; on timeout the refund
// stays pending (never marked sent) and the button is restored so the
// same idempotent retry can be tapped again safely.
const REFUND_TIMEOUT_MS=20000;
async function refundFetch(payload){
  const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
  const timer=ctrl?setTimeout(()=>ctrl.abort(),REFUND_TIMEOUT_MS):null;
  try{
    return await fetch('/api/payments/refund-request',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify(payload),signal:ctrl?ctrl.signal:undefined});
  } finally { if(timer) clearTimeout(timer); }
}
function refundNotice(msg){
  try{ if(typeof toast==='function') return toast(msg); }catch(e){}
  const el=document.querySelector('#reqMsg'); if(el) el.textContent=msg;
}
async function ensurePiAuthWithTimeout(){
  return Promise.race([ensurePiAuth(),new Promise((_,rej)=>setTimeout(()=>rej(Object.assign(new Error('Pi sign-in timed out'),{name:'TimeoutError'})),REFUND_TIMEOUT_MS))]);
}
// Save/clear the voluntary public payout address against the signed-in
// Pi account (private/admin-only server-side). Field is cleared after
// saving so the address does not linger on screen/device storage.
document.addEventListener('click',async e=>{
  const b=e.target.closest&&e.target.closest('#savePayoutAddress'); if(!b) return;
  const msg=$('payoutAddressMsg');
  const parsed=voluntaryPayoutAddress('profilePayoutAddress');
  if(!parsed.ok){ if(msg)msg.textContent='⚠️ '+parsed.error; return; }
  b.disabled=true;
  try{
    if(!await ensurePiAuthWithTimeout()){ if(msg)msg.textContent='Pi sign-in is required — address not saved.'; return; }
    const res=await apiFetch('/api/payout-address',{method:'POST',body:JSON.stringify({payoutAddress:parsed.address||''})});
    const data=await res.json().catch(()=>({}));
    if(res.ok&&data.stored){
      $('profilePayoutAddress').value='';
      if(msg)msg.textContent=parsed.address
        ?`✅ Public payout address saved privately (${data.payoutAddressMasked||'masked'}) for manual payment of pending payouts/refunds. Only the operator admin queue can see it.`
        :'✅ Saved public payout address cleared.';
    } else if(msg) msg.textContent='⚠️ '+(data.note||data.error||'Address was not saved — please retry after Pi sign-in.');
  }catch(err){ if(msg)msg.textContent='⚠️ Address save failed — not saved. Please retry.'; }
  finally{ b.disabled=false; }
});

// Refund approval button: retries the automatic refund payout for a pending
// refund (same idempotency key server-side, so it can never double-pay).
document.addEventListener('click',async e=>{
  const b=e.target.closest&&e.target.closest('[data-approve-refund]'); if(!b) return;
  const r=refundRequests.find(x=>x.id===b.dataset.approveRefund); if(!r||!r.paymentId) return;
  const parsedAddress=voluntaryPayoutAddress('profilePayoutAddress');
  if(!parsedAddress.ok){ refundNotice(parsedAddress.error); return; }
  b.disabled=true; b.textContent='Approving…';
  try{
    if(!await ensurePiAuthWithTimeout()){ refundNotice('Pi sign-in is required — refund still pending, not sent yet.'); return; }
    const res=await refundFetch({itemId:r.itemId,paymentId:r.paymentId,amount:r.amount,payoutAddress:parsedAddress.address||undefined});
    const data=await res.json().catch(()=>({}));
    if(data.refundStatus) r.status=data.refundStatus;
    if(data.txid) r.txid=data.txid;
    saveRefunds(); renderMyRequests();
    refundNotice(data.manualSent||r.status==='refund_sent_manual'?'Refund paid manually ✓ — automatic payout locked out, not sent again.':data.refundSent?'Refund sent automatically ✓':(REFUND_LABELS[r.status]||data.note||'Refund still pending — not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'));
  }catch(err){
    if(r.status!=='refund_sent_automatic'&&r.status!=='refund_sent_manual') r.status='requested_pending_operator_payout';
    saveRefunds();
    refundNotice(err&&(err.name==='AbortError'||err.name==='TimeoutError')
      ?'Refund check timed out — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'
      :'Refund check failed — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.');
  }finally{
    if(b.isConnected){ b.disabled=false; b.textContent='Approve automatic refund'; }
  }
});

  function renderMyRequests(){
    let box=$('myRequests');
    if(!box){ box=document.createElement('div'); box.id='myRequests'; $('reqForm').after(box); }
    const mine=myRequests.filter(r=>L.canDeleteLocalRequest(r,user?.username));
    const refundsHtml=refundRequests.length ? '<h3>My refund requests</h3>' + refundRequests.map(r=>`<p class="muted">“${esc(r.title)}” · ${r.amount} Pi · ${esc(REFUND_LABELS[r.status]||r.status)}${r.txid&&(r.status==='refund_sent_manual'||r.status==='refund_sent_automatic')?' · tx '+esc(String(r.txid).slice(0,12))+'…':''}${r.status==='requested_pending_operator_payout'&&r.paymentId?` <button class="btn small" data-approve-refund="${esc(r.id)}">Approve automatic refund</button>`:''}</p>`).join('') : '';
    box.innerHTML = (mine.length ? '<h3>My local dataset requests</h3>' + mine.map(r=>`<article class="card"><h3>${esc(r.title)}</h3><p class="muted">${esc(r.language)} · ${esc(r.type)} · ${Number(r.clips)||0} clips · ${esc(r.status||'saved')}</p><button class="btn small ghost" data-delete-request="${esc(r.id)}">Delete local request</button></article>`).join('') : '') + refundsHtml;
    box.querySelectorAll('[data-delete-request]').forEach(b=>b.onclick=async ()=>{
      const r=myRequests.find(x=>x.id===b.dataset.deleteRequest);
      const refund=L.refundOnDelete(r,user?.username);
      if(!refund.eligible) return;
      const ask=refund.refundNeeded
        ? `Delete “${r.title}” and request a refund of ${refund.amount} Pi? The refund is approved and sent automatically from the app outgoing wallet after checking your original payment; if that wallet is not ready yet, it stays pending and the Approve automatic refund button retries it. Pi network fees already paid cannot be returned.`
        : `Delete “${r.title}” from this device? ${refund.label}`;
      if(!confirm(ask)) return;
      const parsedAddress=voluntaryPayoutAddress('profilePayoutAddress');
      if(refund.refundNeeded&&!parsedAddress.ok){ $('reqMsg').textContent=parsedAddress.error+' Request not deleted.'; return; }
      let status=refund.status;
      if(refund.refundNeeded && refund.paymentId && inPiBrowser){
        let refundAuth=false; try{ refundAuth=await ensurePiAuthWithTimeout(); }catch(e){ refundAuth=false; } if(!refundAuth){ $('reqMsg').textContent='Pi sign-in is required to request this refund. Request not deleted.'; return; }
        try{
          const res=await refundFetch({itemId:r.id,paymentId:refund.paymentId,amount:refund.amount,payoutAddress:parsedAddress.address||undefined});
          if(res.ok){ const data=await res.json(); status=data.refundStatus||status; if(data.txid)refund.txid=data.txid; }
          else if([400,401,403].includes(res.status)){ const data=await res.json().catch(()=>({})); $('reqMsg').textContent='Refund request rejected: '+(data.error||res.status)+'. Request not deleted.'; return; }
          else status='requested_payment_unverified';
        }catch(e){ status='requested_pending_operator_payout'; }
      }
      if(refund.refundNeeded && !refundRequests.some(x=>x.itemId===r.id||(refund.paymentId&&x.paymentId===refund.paymentId))){
        refundRequests.unshift({id:'refund-'+Date.now(),itemId:r.id,title:r.title,amount:refund.amount,paymentId:refund.paymentId,txid:refund.txid,status,createdAt:new Date().toISOString()});
        saveRefunds();
      }
      myRequests=myRequests.filter(x=>x.id!==r.id); saveRequests(); renderMyRequests();
      if(accessToken){ apiFetch('/api/dataset-requests',{method:'POST',body:JSON.stringify({id:r.id,status:'deleted'})}).then(()=>fetchServerData()).catch(()=>{}); }
      $('reqMsg').textContent=refund.refundNeeded?`Dataset request deleted. ${REFUND_LABELS[status]||status}`:'Local dataset request deleted from this device.';
    });
  }
  function saveLocalRequest(f,status,funding,requestId){
    myRequests.unshift({id:requestId||('req-'+Date.now()),title:f.title,description:f.description,language:f.language,type:f.type,tier:f.tier,clips:Number(f.clips),payPerClip:Number(f.payPerClip),owner:user?.username||null,status,funding:funding||null,created:new Date().toISOString()});
    saveRequests(); renderMyRequests();
  }

  const tasks = [
    {id:'gv1',title:'Pidgin market haggling',prompt:'“How much be dis tomato? Abeg reduce am small, I be regular customer.” Talk am like real market.',language:'Nigerian Pidgin',type:'Market & prices',region:'Lagos, Nigeria',pay:0.2,status:'open',demo:true},
    {id:'gv2',title:'Hausa morning greetings',prompt:'Greet an elder, ask about family and the farm, in natural Hausa.',language:'Hausa',type:'Everyday chat',region:'Kano, Nigeria',pay:0.2,status:'open',demo:true},
    {id:'gv3',title:'Yorùbá numbers & dates',prompt:'Count 1–20, then say today\u2019s date and a phone number slowly.',language:'Yorùbá',type:'Numbers & dates',region:'Ibadan, Nigeria',pay:0.15,status:'open',demo:true},
    {id:'gv4',title:'Igbo describe your street',prompt:'Describe your street in the morning — sounds, people, shops — in Igbo.',language:'Igbo',type:'Describe a scene',region:'Enugu, Nigeria',pay:0.2,status:'open',demo:true},
    {id:'gv5',title:'Swahili bus directions',prompt:'Explain how to get from the market to the bus station, in Swahili.',language:'Swahili',type:'Everyday chat',region:'Nairobi, Kenya',pay:0.2,status:'open',demo:true},
    {id:'gv6',title:'Tagalog code-switch chat',prompt:'Chat naturally mixing Tagalog and English, like with a friend.',language:'Tagalog',type:'Code-switching',region:'Manila, Philippines',pay:0.2,status:'open',demo:true},
    {id:'gv7',title:'Bengali read a sentence',prompt:'Read the sentence on screen clearly, at natural speed.',language:'Bengali',type:'Read a sentence',region:'Dhaka, Bangladesh',pay:0.15,status:'open',demo:true},
    {id:'gv8',title:'Urdu market prices',prompt:'Ask prices for rice, oil and vegetables and negotiate politely, in Urdu.',language:'Urdu',type:'Market & prices',region:'Lahore, Pakistan',pay:0.2,status:'open',demo:true}
  ];

  function fillSelect(el, items, allLabel){
    el.innerHTML = (allLabel?`<option>${allLabel}</option>`:'') + items.map(i=>`<option>${i}</option>`).join('');
  }
  fillSelect($('fLang'), L.LANGUAGES, 'All languages');
  fillSelect($('fType'), L.TASK_TYPES, 'All types');
  fillSelect($('rLang'), L.LANGUAGES); fillSelect($('rType'), L.TASK_TYPES);

  function render(){
    boardTasks=L.mergeBoardTasks(tasks,serverRequests,myRequests);
    const list = L.filterTasks(boardTasks,{query:$('q').value,language:$('fLang').value,type:$('fType').value});
    $('tasks').innerHTML = list.length ? list.map(t=>`
      <article class="card">
        <span class="tag">${esc(t.language)}</span><span class="tag">${esc(t.type)}</span>${t.demo?'<span class="tag demo">DEMO</span>':''}${t.server?'<span class="tag">FUNDED</span>':''}
        <h3>${esc(t.title)}</h3><p>${esc(t.prompt)}</p>
        <p class="muted">📍 ${esc(t.region)} · ~20 seconds</p>
        <p class="pay">${esc(t.pay)} Pi <small>per approved clip</small></p>
        <button class="btn primary" data-task="${esc(t.id)}">🎙️ Record this</button>
      </article>`).join('')
      : '<p>No tasks match — try another language.</p>';
    document.querySelectorAll('[data-task]').forEach(b=>b.onclick=()=>openRecord(b.dataset.task));
  }
  ['q','fLang','fType'].forEach(id=>$(id).addEventListener('input',render));
  render();

  function openRecord(id){
    currentTask = boardTasks.find(t=>t.id===id) || tasks.find(t=>t.id===id);
    $('record').hidden = false;
    $('recTitle').textContent = `Record: ${currentTask.title} (${currentTask.language})`;
    $('recPrompt').textContent = currentTask.prompt;
    $('recMsg').textContent = 'First tick your consent boxes — the mic only opens after that.';
    $('record').scrollIntoView({behavior:'smooth'});
  }
  function consent(){
    return {age18:$('cAge').checked, ownVoice:$('cOwn').checked,
      noCloningUnderstood:$('cNoClone').checked, deletionUnderstood:$('cDelete').checked,
      tier:$('cTier').value};
  }

  // Recording: MediaRecorder with upload fallback (low-end Android friendly)
  let recorder=null, chunks=[], startedAt=0, timer=null;
  $('recBtn').onclick = async () => {
    if (recorder && recorder.state==='recording'){ recorder.stop(); return; }
    const v = L.validateConsent(consent());
    if (!v.ok){ $('recMsg').textContent = '⚠️ ' + v.errors.join(' '); return; }
    try{
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      chunks=[]; recorder = new MediaRecorder(stream);
      recorder.ondataavailable = e=>chunks.push(e.data);
      recorder.onstop = () => {
        stream.getTracks().forEach(t=>t.stop());
        clearInterval(timer);
        audioSeconds = Math.max(1, Math.round((Date.now()-startedAt)/1000));
        audioBlob = new Blob(chunks,{type:recorder.mimeType||'audio/webm'});
        $('playback').src = URL.createObjectURL(audioBlob);
        $('playback').hidden = false;
        $('recBtn').textContent = '● Record again';
        $('submitSample').disabled = false;
        $('recMsg').textContent = `Recorded ${audioSeconds}s. Listen back — only submit your own clear voice.`;
      };
      recorder.start(); startedAt = Date.now();
      $('recBtn').textContent = '■ Stop recording';
      timer = setInterval(()=>{ $('recTime').textContent = Math.round((Date.now()-startedAt)/1000)+'s'; },250);
    }catch(e){
      $('recMsg').textContent = 'Mic unavailable here — use “Upload audio instead”. (In Pi Browser, allow microphone permission.)';
    }
  };
  $('upload').onchange = e => {
    const f = e.target.files[0]; if(!f) return;
    audioBlob = f; audioSeconds = 20;
    $('playback').src = URL.createObjectURL(f); $('playback').hidden = false;
    $('submitSample').disabled = false;
    $('recMsg').textContent = `Uploaded ${f.name}. Check it is your own voice before submitting.`;
  };
  $('submitSample').onclick = async () => {
    const v = L.validateSample({language:currentTask.language,type:currentTask.type,seconds:audioSeconds,consent:consent()});
    if (!v.ok){ $('recMsg').textContent = '⚠️ ' + v.errors.join(' '); return; }
    const parsedAddress=voluntaryPayoutAddress('payoutAddress');
    if(!parsedAddress.ok){ $('recMsg').textContent='⚠️ '+parsedAddress.error; return; }
    $('submitSample').disabled = true;
    const contributionId='clip-'+Date.now()+'-'+Math.random().toString(36).slice(2,8);
    // Proof metadata only — audio itself is never uploaded/stored yet.
    const payload={id:contributionId,requestId:currentTask.server?currentTask.id:null,
      taskId:currentTask.id,language:currentTask.language,type:currentTask.type,
      seconds:audioSeconds,payPerClip:currentTask.pay,consent:consent(),
      payoutAddress:parsedAddress.address||undefined,
      proof:{durationSeconds:audioSeconds,mimeType:audioBlob?audioBlob.type:null,
        sizeBytes:audioBlob?audioBlob.size:null,recordedAt:new Date().toISOString()}};
    let stored=false;
    if(inPiBrowser && await ensurePiAuth()){
      try{
        const res=await apiFetch('/api/contributions',{method:'POST',body:JSON.stringify(payload)});
        const data=await res.json().catch(()=>({}));
        stored=Boolean(data.stored);
        if(!res.ok) $('recMsg').textContent='⚠️ '+(data.error||'Contribution record was rejected.');
      }catch(e){ stored=false; }
    }
    // Address goes to the server only — never into localStorage.
    const localPayload=Object.assign({},payload); delete localPayload.payoutAddress;
    if(parsedAddress.address) $('payoutAddress').value='';
    localContributions.unshift({id:contributionId,requestId:payload.requestId,taskId:payload.taskId,
      language:payload.language,type:payload.type,seconds:audioSeconds,amount:currentTask.pay,
      status:'in_review',mine:true,server:stored,payload:localPayload,createdAt:new Date().toISOString()});
    saveLocalContributions(); renderContributions();
    if(stored) fetchServerData();
    $('recMsg').textContent = !inPiBrowser
      ? `✅ DEMO: sample saved on this device for review with consent tier "${L.CONSENT_TIERS[consent().tier]}". Audio is not uploaded; in Pi Browser the contribution record (metadata only) is stored on the server and on approval ${currentTask.pay} Pi is paid to your wallet.`
      : stored
        ? '✅ Contribution recorded on the server for requester review (proof metadata only; audio is not stored). On approval, Pi is paid to your wallet.'
        : '✅ Contribution saved on this device for review (server store not configured/unavailable yet; audio is not stored). It will sync after sign-in once the store is live. On approval, Pi is paid to your wallet.';
    render();
  };

  // Pi SDK auth. accessToken/user are memory-only, so a restored or
  // previously signed-in UI state must re-authenticate before payment.
  function initPi(){
    if(!window.Pi) return Promise.resolve(false);
    if(!piInitPromise){
      piInitPromise = Promise.resolve(window.Pi.init({version:'2.0', sandbox: L.isSandboxHost(location.hostname, location.search)}))
        .then(()=>true)
        .catch(e=>{ console.warn('Pi.init',e); piInitPromise=null; return false; });
    }
    return piInitPromise;
  }
  async function onIncompletePayment(payment){
    if(payment?.transaction?.txid){
      await paymentPost('/api/payments/complete',{paymentId:payment.identifier,txid:payment.transaction.txid}).catch(()=>{});
    }
  }
  let authInFlight=null;
async function ensurePiAuth(){
  if(authInFlight) return authInFlight;
  authInFlight=ensurePiAuthOnce().finally(()=>{authInFlight=null;});
  return authInFlight;
}
async function ensurePiAuthOnce(){
    if(!window.Pi||(!inPiBrowser&&!await detectPiBrowser())) return false;
    if(accessToken && user) return true;
    if(!await initPi()) return false;
    try{
      const auth = await window.Pi.authenticate(['username','payments'], onIncompletePayment);
      if(!auth?.accessToken) return false;
      accessToken = auth.accessToken;
      const r = await fetch('/api/verify',{method:'POST',headers:{Authorization:'Bearer '+accessToken}});
      const me = r.ok ? await r.json() : null;
      user = {username: me?.username || auth.user.username, uid: me?.uid || auth.user.uid};
      authVerified=true; localStorage.setItem('gv_user',JSON.stringify(user)); updateAuthUi();
      syncLocalRecords().catch(()=>{});
      $('profileText').innerHTML = `Signed in as <strong>@${user.username}</strong>. Approved clips, reputation and Pi earnings will appear here.`;

      return true;
    }catch(e){ accessToken=null; authVerified=false; updateAuthUi(); console.warn('Pi authenticate',e); return false; }
  }
  // Payment smoothness: Pi SDK retries approval/completion callbacks roughly
// every 10s on failure, so server calls must be retry-safe and a transient
// failure must never settle the funding promise while the Pi overlay is
// still open (the user could still pay and lose the item).
let paymentInFlight=false;
async function paymentPost(path,body){
  const retryable=[408,425,429,500,502,503,504];
  let lastErr=null;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const ctrl=typeof AbortController!=='undefined'?new AbortController():null;
      const timer=ctrl?setTimeout(()=>ctrl.abort(),10000):null;
      let res;
      try{
        res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
      }finally{ if(timer)clearTimeout(timer); }
      if(res.ok) return res;
      const err=new Error('Server approval/completion failed ('+res.status+')'); err.status=res.status;
      if(!retryable.includes(res.status)) throw err;
      lastErr=err;
    }catch(e){
      if(e&&e.status&&!retryable.includes(e.status)) throw e;
      lastErr=e;
    }
    if(attempt<2) await new Promise(r=>setTimeout(r,attempt?1500:600));
  }
  throw lastErr||new Error('Payment server call failed');
}
function fundDataset(amount, f, requestId){
    if(paymentInFlight) return Promise.reject(new Error('A Pi payment is already in progress — finish or cancel it first.'));
    paymentInFlight=true;
    return new Promise((resolve,reject)=>{
      let settled=false, txidSeen=null;
      const settle=(fn,val)=>{ if(settled) return; settled=true; paymentInFlight=false; fn(val); };
      const network=L.isSandboxHost(location.hostname, location.search)?'testnet':'mainnet';
      const paidPending=(id,txid)=>settle(resolve,{ok:true,paymentId:id,txid,amount,network,completionPending:true});
      try{
        window.Pi.createPayment(
          {amount, memo:`GlobalVoice dataset: ${f.title}`.slice(0,120), metadata:{kind:'dataset_funding',requestId,language:f.language,clips:Number(f.clips)}},
          { onReadyForServerApproval: async id => {
              // Never settle here: SDK retries ~every 10s, user may still pay.
              try{ await paymentPost('/api/payments/approve',{paymentId:id}); }
              catch(err){ console.error('approval pending',err); }
            },
            onReadyForServerCompletion: async (id,txid) => {
              txidSeen=txid;
              try{
                await paymentPost('/api/payments/complete',{paymentId:id,txid});
                settle(resolve,{ok:true,paymentId:id,txid,amount,network});
              }catch(err){
                // Pi already moved on-chain: keep the request saved.
                console.error('completion pending',err);
                paidPending(id,txid);
              }
            },
            onCancel: id => { if(txidSeen) return paidPending(id,txidSeen); settle(reject,new Error('Payment cancelled — nothing charged.')); },
            onError: (err,payment) => {
              const txid=payment&&payment.transaction&&payment.transaction.txid;
              if(txid) return paidPending(payment.identifier,txid);
              settle(reject,err instanceof Error ? err : new Error('Payment error — nothing was charged. Please try again.'));
            } });
      }catch(err){ settle(reject,err); }
    });
  }

  // Dataset request + Pi funding (U2A)
  function updateCost(){
    const f = new FormData($('reqForm'));
    const cost = L.datasetCost(f.get('clips'), f.get('payPerClip'));
    $('costNote').textContent = `Total funding: ${cost} Pi (includes 5% platform fee). Contributors receive the full per-clip pay.`;
  }
  $('reqForm').addEventListener('input', updateCost); updateCost();
  $('reqForm').onsubmit = async e => {
    e.preventDefault();
    const btn=e.target.querySelector('[type="submit"]'); if(btn&&btn.disabled) return;
    if(btn){btn.disabled=true;btn.textContent='Processing…';}
    try{
    const f = Object.fromEntries(new FormData(e.target).entries());
    f.noIdentify = !!f.noIdentify; f.noCloning = !!f.noCloning;
    const v = L.validateRequest(f);
    if (!v.ok){ $('reqMsg').textContent = '⚠️ ' + v.errors.join(' '); return; }
    const refundAddressValue=String(f.refundPayoutAddress||'').trim();
    if(refundAddressValue&&!L.isValidPublicPiAddress(refundAddressValue)){
      $('reqMsg').textContent='⚠️ That is not a valid public Pi address (G + 55 characters). Enter only your PUBLIC address starting with G — never a secret seed (S…), passphrase or password — or leave it empty. Nothing was charged.';
      return;
    }
    const amount = L.datasetCost(f.clips, f.payPerClip);
    if (!inPiBrowser){
      saveLocalRequest(f,'demo saved',{ok:true,demo:true,amount});
      $('reqMsg').textContent = `✅ DEMO: dataset request validated and saved locally. In Pi Browser this funds ${amount} Pi via Pi payment; clips then open to verified Pioneers.`;
      return;
    }
    if (!await ensurePiAuth()){
      $('reqMsg').textContent = '⚠️ Pi sign-in is required to fund this dataset. Nothing was posted or charged.';
      return;
    }
    try{
      const requestId='req-'+Date.now();
      const funding=await fundDataset(amount, f, requestId);
      saveLocalRequest(f,'funded',funding,requestId);
      let stored=false;
      if(!funding.completionPending){
        try{
          const res=await apiFetch('/api/dataset-requests',{method:'POST',body:JSON.stringify({id:requestId,title:f.title,description:f.description,language:f.language,type:f.type,tier:f.tier,clips:Number(f.clips),payPerClip:Number(f.payPerClip),noIdentify:true,noCloning:true,paymentId:funding.paymentId,refundPayoutAddress:refundAddressValue||undefined})});
          const data=await res.json().catch(()=>({})); stored=Boolean(data.stored);
        }catch(e){ stored=false; }
      }
      if(stored) fetchServerData();
      $('reqMsg').textContent = funding.completionPending ? '✅ Pi paid and dataset saved locally. Confirmation still syncing with Pi; the cross-device record syncs after sign-in once completion confirms.' : stored ? '✅ Dataset funded with Pi and stored on the server — voice tasks are open to Pioneers on any device.' : '✅ Dataset funded with Pi and saved on this device (server store not configured/unavailable yet, so not cross-device yet). It will sync after sign-in once the store is live.';
    }catch(err){ $('reqMsg').textContent = '⚠️ '+(err.message || 'Payment failed — dataset not funded.'); }
    }finally{ if(btn){btn.disabled=false;btn.textContent='Fund dataset with Pi';} }
  };

  renderMyRequests(); renderContributions(); fetchServerData().catch(()=>{});
function updateAuthUi(){
  const ui=L.authUiState({savedUsername:user&&user.username,verifiedUsername:authVerified&&user&&user.username,inPiBrowser,sandbox});
  const ab=document.querySelector('#authBtn'); if(ab)ab.textContent=ui.authLabel;
  const wb=document.querySelector('#piSignInBtn'); if(wb){wb.hidden=!ui.showWebSignIn;wb.style.display=ui.showWebSignIn?'':'none';}
  const banner=document.querySelector('#modeNote'); if(banner)banner.textContent=ui.banner;
  return ui;
}
{const sw=L.networkSwitcher(sandbox);if(sandbox&&!document.title.startsWith('[TESTNET]'))document.title='[TESTNET] '+document.title;const b=document.createElement('div');b.className='networkBanner';b.style.cssText='background:'+(sandbox?'#7c3aed':'#4c1d95')+';color:#fff;text-align:center;padding:8px;font-weight:700';b.append(document.createTextNode(sw.label+' '));const a=document.createElement('a');a.href=sw.href;a.target=sw.target;a.rel='noopener';a.textContent=sw.linkText;a.style.cssText='color:#fff;text-decoration:underline';a.onclick=e=>{try{if(window.top&&window.top!==window){e.preventDefault();window.top.location.href=sw.href;}}catch(err){}};b.append(a);document.body.prepend(b);const sb=document.querySelector('#piSignInBtn');if(sb){sb.textContent=sw.signInLabel;sb.title='Sign in with your Pi account on '+sw.network+' (web, outside Pi Browser). Same Pi username; network is set by this separate app.';}updateAuthUi();}
async function detectPiBrowser(){
  if(inPiBrowser){updateAuthUi();return true;}
  if(!window.Pi||!await initPi()){updateAuthUi();return false;}
  try{
    const checks=[];
    if(Pi.getPiHostAppInfo)checks.push(Pi.getPiHostAppInfo().then(info=>/pi/i.test(String(info&&info.hostApp||''))));
    if(Pi.nativeFeaturesList)checks.push(Pi.nativeFeaturesList().then(features=>Array.isArray(features)&&features.length>0));
    if(checks.length)inPiBrowser=await Promise.race([Promise.allSettled(checks).then(rs=>rs.some(r=>r.status==='fulfilled'&&r.value)),new Promise(r=>setTimeout(()=>r(false),1500))]);
  }catch(e){}
  updateAuthUi();return inPiBrowser;
}
  // Pi auth
  detectPiBrowser();
  $('authBtn').onclick = async () => {
    if (!inPiBrowser&&!await detectPiBrowser()){ $('modeNote').textContent='Regular browser: use Sign in with Pi (web), or open this app in Pi Browser for payments.'; return; }
    if (!await ensurePiAuth()) $('modeNote').textContent = 'Pi sign-in failed. Please try again in Pi Browser.';
  };
})();
