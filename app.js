(function(){
  const L = window.GlobalVoiceLogic;
  const $ = id => document.getElementById(id);
  const DEMO = !window.Pi;
  let user = null, currentTask = null, audioBlob = null, audioSeconds = 0;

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
    const list = L.filterTasks(tasks,{query:$('q').value,language:$('fLang').value,type:$('fType').value});
    $('tasks').innerHTML = list.length ? list.map(t=>`
      <article class="card">
        <span class="tag">${t.language}</span><span class="tag">${t.type}</span>${t.demo?'<span class="tag demo">DEMO</span>':''}
        <h3>${t.title}</h3><p>${t.prompt}</p>
        <p class="muted">📍 ${t.region} · ~20 seconds</p>
        <p class="pay">${t.pay} Pi <small>per approved clip</small></p>
        <button class="btn primary" data-task="${t.id}">🎙️ Record this</button>
      </article>`).join('')
      : '<p>No tasks match — try another language.</p>';
    document.querySelectorAll('[data-task]').forEach(b=>b.onclick=()=>openRecord(b.dataset.task));
  }
  ['q','fLang','fType'].forEach(id=>$(id).addEventListener('input',render));
  render();

  function openRecord(id){
    currentTask = tasks.find(t=>t.id===id);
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
  $('submitSample').onclick = () => {
    const v = L.validateSample({language:currentTask.language,type:currentTask.type,seconds:audioSeconds,consent:consent()});
    if (!v.ok){ $('recMsg').textContent = '⚠️ ' + v.errors.join(' '); return; }
    currentTask.status = 'in_review';
    $('recMsg').textContent = DEMO
      ? `✅ DEMO: sample submitted for review with consent tier "${L.CONSENT_TIERS[consent().tier]}". In production it uploads with its consent record; on approval ${currentTask.pay} Pi is paid to your wallet.`
      : '✅ Sample submitted for review. On approval, Pi is paid to your wallet.';
    $('submitSample').disabled = true; render();
  };

  // Dataset request + Pi funding (U2A)
  function updateCost(){
    const f = new FormData($('reqForm'));
    const cost = L.datasetCost(f.get('clips'), f.get('payPerClip'));
    $('costNote').textContent = `Total funding: ${cost} Pi (includes 5% platform fee). Contributors receive the full per-clip pay.`;
  }
  $('reqForm').addEventListener('input', updateCost); updateCost();
  $('reqForm').onsubmit = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target).entries());
    f.noIdentify = !!f.noIdentify; f.noCloning = !!f.noCloning;
    const v = L.validateRequest(f);
    if (!v.ok){ $('reqMsg').textContent = '⚠️ ' + v.errors.join(' '); return; }
    const amount = L.datasetCost(f.clips, f.payPerClip);
    if (DEMO || !user){
      $('reqMsg').textContent = `✅ DEMO: dataset request validated. In Pi Browser this funds ${amount} Pi via Pi payment; clips then open to verified Pioneers.`;
      return;
    }
    try{
      await window.Pi.createPayment(
        {amount, memo:`GlobalVoice dataset: ${f.title}`.slice(0,120), metadata:{kind:'dataset_funding',language:f.language,clips:Number(f.clips)}},
        { onReadyForServerApproval: id => fetch('/api/payments/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paymentId:id})}),
          onReadyForServerCompletion: (id,txid) => fetch('/api/payments/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paymentId:id,txid})}),
          onCancel: () => { $('reqMsg').textContent='Payment cancelled — nothing charged.'; },
          onError: err => { $('reqMsg').textContent='Payment error: '+err.message; } });
      $('reqMsg').textContent = '✅ Dataset funded with Pi. Voice tasks will open to Pioneers.';
    }catch(err){ $('reqMsg').textContent = 'Payment error: '+err.message; }
  };

  if(L.isSandboxHost(location.hostname, location.search)){document.title='[TESTNET] '+document.title;const b=document.createElement('div');b.textContent='🧪 Pi Testnet staging — free test Pi only, no real Pi moves here.';b.style.cssText='background:#7c3aed;color:#fff;text-align:center;padding:8px;font-weight:700';document.body.prepend(b);}
  // Pi auth
  $('authBtn').onclick = async () => {
    if (!window.Pi){ $('modeNote').textContent='Open this app inside Pi Browser to sign in with Pi. Demo mode: no real Pi moves.'; return; }
    try{
      window.Pi.init({version:'2.0', sandbox: L.isSandboxHost(location.hostname, location.search)});
      const auth = await window.Pi.authenticate(['username','payments'], p=>console.log('incomplete payment',p));
      const r = await fetch('/api/verify',{method:'POST',headers:{Authorization:'Bearer '+auth.accessToken}});
      const me = await r.json();
      user = me;
      $('authBtn').textContent = '👋 @'+(me.username||'Pioneer');
      $('profileText').innerHTML = `Signed in as <strong>@${me.username||'Pioneer'}</strong>. Approved clips, reputation and Pi earnings will appear here.`;
      $('modeNote').textContent = 'Connected in Pi Browser.';
    }catch(e){ $('modeNote').textContent = 'Pi sign-in failed: '+e.message; }
  };
})();
