'use strict'

const http = require('node:http')
const { URL } = require('node:url')
const QRCode = require('qrcode')

const MAX_BODY_BYTES = 4096
const DEFAULT_CODE_REQUEST_TIMEOUT_MS = 45_000

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  })
  res.end(JSON.stringify(body))
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }))
        req.destroy()
        return
      }
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      if (!body) return resolve({})
      try { resolve(JSON.parse(body)) } catch (_) { reject(Object.assign(new Error('Send valid JSON.'), { statusCode: 400 })) }
    })
    req.on('error', reject)
  })
}

function runtimeTelemetry(runtime = {}) {
  const now = Date.now()
  const started = Date.parse(runtime.processStartedAt || '')
  const connected = Date.parse(runtime.connectedAt || '')
  const uptimeSeconds = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : null
  const connectedSeconds = runtime.connected && Number.isFinite(connected) ? Math.max(0, Math.floor((now - connected) / 1000)) : 0
  const sessionHealthy = Boolean(runtime.connected && runtime.ready && runtime.registered)
  return { uptimeSeconds, connectedSeconds, sessionHealthy, processStartedAt: runtime.processStartedAt || null, connectedAt: runtime.connectedAt || null, lastDisconnectedAt: runtime.lastDisconnectedAt || null, lastDisconnectStatus: runtime.lastDisconnectStatus || 0, lastDisconnectError: runtime.lastDisconnectError || '', reconnectAttempts: Number(runtime.reconnectAttempts || 0) }
}

function page() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#102a43">
<title>Orbit Growth Control Center</title>
<style>
:root{--ink:#102a43;--muted:#627d98;--line:#d9e2ec;--soft:#f5f8fb;--card:#fff;--brand:#1769aa;--brand-dark:#0b4f83;--green:#16855b;--green-soft:#e8f7ef;--amber:#a65f00;--amber-soft:#fff5df;--red:#b42318;--red-soft:#fff0ee;--shadow:0 14px 40px rgba(16,42,67,.08)}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:#f2f6fa;color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}button,input,select{font:inherit}button{cursor:pointer;border:0}.app{display:grid;grid-template-columns:248px minmax(0,1fr);min-height:100vh}.sidebar{background:var(--ink);color:#fff;padding:24px 16px;display:flex;flex-direction:column;gap:28px}.brand{display:flex;align-items:center;gap:12px;padding:4px 10px}.brand-mark{display:grid;place-items:center;width:38px;height:38px;border-radius:12px;background:linear-gradient(135deg,#43c6ac,#1985c8);font-weight:800}.brand strong{display:block;font-size:15px}.brand span{display:block;color:#9fb3c8;font-size:12px;margin-top:2px}.nav{display:grid;gap:6px}.nav a{color:#c8d5e3;text-decoration:none;border-radius:10px;padding:12px 14px;font-size:14px;font-weight:650}.nav a:hover,.nav a.active{background:rgba(255,255,255,.12);color:#fff}.sidebar-footer{margin-top:auto;padding:14px;border:1px solid rgba(255,255,255,.14);border-radius:12px;color:#b8c7d8;font-size:12px;line-height:1.5}.main{min-width:0}.topbar{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:24px clamp(20px,4vw,52px) 10px}.eyebrow{color:var(--brand);font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}.topbar h1{margin:6px 0 0;font-size:clamp(24px,3vw,34px);letter-spacing:-.03em}.status-pill{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:999px;background:#fff;padding:9px 13px;color:var(--muted);font-size:13px;font-weight:750;white-space:nowrap}.dot{width:9px;height:9px;border-radius:50%;background:#9fb3c8}.dot.green{background:#21a66f;box-shadow:0 0 0 4px #e8f7ef}.dot.amber{background:#e0a11a}.content{padding:18px clamp(20px,4vw,52px) 56px;max-width:1320px}.banner{display:flex;align-items:center;gap:14px;border:1px solid #b7e4ca;background:var(--green-soft);color:#075e3a;border-radius:16px;padding:17px 19px;margin-bottom:20px;box-shadow:var(--shadow)}.banner strong{display:block;font-size:15px}.banner span{display:block;color:#317258;font-size:13px;margin-top:3px}.banner-icon{display:grid;place-items:center;width:38px;height:38px;border-radius:50%;background:#bcebd0;font-weight:900}.grid{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(280px,.65fr);gap:20px}.card{background:var(--card);border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow);padding:22px}.card h2,.card h3{margin:0}.card h2{font-size:18px;letter-spacing:-.02em}.card h3{font-size:15px}.card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:18px}.muted{color:var(--muted);font-size:13px;line-height:1.55}.runtime-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:18px}.metric{background:var(--soft);border-radius:12px;padding:13px}.metric-label{display:block;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:800}.metric-value{display:block;margin-top:6px;font-size:14px;font-weight:750}.method-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.method{border:1px solid var(--line);border-radius:14px;padding:16px;background:#fff;transition:.2s ease}.method.selected{border-color:#5aa7d9;background:#f0f8ff;box-shadow:0 0 0 3px #dceffc}.method h3{margin-bottom:6px}.method p{margin:0 0 14px}.btn{border-radius:10px;padding:10px 14px;font-weight:750;font-size:13px}.btn-primary{background:var(--brand);color:#fff}.btn-primary:hover{background:var(--brand-dark)}.btn-secondary{background:#e8f1f8;color:var(--brand-dark)}.btn-ghost{background:transparent;color:var(--brand);padding-left:0;padding-right:0}.btn:disabled{opacity:.5;cursor:not-allowed}.pairing-area{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}.qr-wrap{display:grid;place-items:center;min-height:250px;background:var(--soft);border-radius:14px;padding:16px}.qr-wrap img{width:min(100%,250px);border-radius:10px}.qr-placeholder{color:var(--muted);text-align:center;font-size:13px}.code-row{display:flex;gap:8px;flex-wrap:wrap}.code-row input{flex:1;min-width:190px;border:1px solid var(--line);border-radius:10px;padding:10px 12px}.code-display{margin-top:12px;background:var(--ink);color:#b8f5d5;border-radius:12px;padding:16px;font:700 24px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;text-align:center;letter-spacing:.14em}.alert{border-radius:12px;padding:12px 14px;margin-top:14px;font-size:13px;line-height:1.45}.alert.warn{background:var(--amber-soft);color:var(--amber)}.alert.error{background:var(--red-soft);color:var(--red)}.feature-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.feature{border:1px solid var(--line);border-radius:14px;padding:17px;background:#fff}.feature-icon{width:34px;height:34px;display:grid;place-items:center;border-radius:10px;background:#e8f1f8;color:var(--brand);font-weight:850;margin-bottom:12px}.feature h3{margin-bottom:7px}.settings-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.setting{border:1px solid var(--line);border-radius:14px;padding:16px}.setting label{display:block;font-size:13px;font-weight:750;margin-bottom:8px}.setting select{width:100%;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fff;color:var(--ink)}.setting-value{background:var(--soft);border-radius:10px;padding:10px 12px;font-size:13px;color:var(--muted);overflow-wrap:anywhere}.toast{position:fixed;right:20px;bottom:20px;background:var(--ink);color:#fff;border-radius:12px;padding:12px 16px;box-shadow:var(--shadow);font-size:13px;z-index:5}.hidden{display:none!important}.section{scroll-margin-top:20px;margin-top:24px}.section:first-child{margin-top:0}
@media(max-width:960px){.app{grid-template-columns:1fr}.sidebar{padding:14px 18px;gap:14px}.brand{padding:0}.nav{display:flex;overflow:auto}.nav a{white-space:nowrap;padding:9px 12px}.sidebar-footer{display:none}.topbar{padding-top:20px}.grid{grid-template-columns:1fr}.feature-grid{grid-template-columns:repeat(2,1fr)}}
  @media(max-width:600px){.topbar{align-items:flex-start;flex-direction:column}.content{padding-left:14px;padding-right:14px}.card{padding:16px;border-radius:15px}.method-grid,.settings-grid,.feature-grid{grid-template-columns:1fr}.runtime-grid{grid-template-columns:1fr 1fr 1fr;gap:6px}.metric{padding:10px 8px}.metric-value{font-size:12px}.banner{align-items:flex-start}}
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">OG</div><div><strong>Orbit Growth</strong><span>WhatsApp control center</span></div></div>
    <nav class="nav" aria-label="Main menu">
      <a class="active" href="#dashboard">Dashboard</a>
      <a href="#pairing">Pair WhatsApp</a>
      <a href="#features">Features</a>
      <a href="#settings">Settings</a>
    </nav>
    <div class="sidebar-footer">Your pairing preference and dashboard state are saved in the persistent auth directory.</div>
  </aside>
  <main class="main">
    <header class="topbar"><div><div class="eyebrow">Operations</div><h1>Control center</h1></div><div class="status-pill"><span id="topDot" class="dot amber"></span><span id="topStatus">Connecting</span></div></header>
    <div class="content">
      <section id="connectedBanner" class="banner hidden" aria-live="polite"><div class="banner-icon">✓</div><div><strong>WhatsApp is connected</strong><span>Your Orbit Growth bot is online and ready to handle messages.</span></div></section>
      <section id="dashboard" class="section">
        <div class="grid">
          <article class="card"><div class="card-head"><div><h2>Connection overview</h2><p class="muted">Live status from the WhatsApp session.</p></div><span id="connectionBadge" class="status-pill"><span class="dot amber"></span>Connecting</span></div><div id="connectionMessage" class="muted">Preparing a secure WhatsApp connection.</div><div class="runtime-grid"><div class="metric"><span class="metric-label">Session</span><span id="sessionValue" class="metric-value">Not linked</span></div><div class="metric"><span class="metric-label">Readiness</span><span id="readyValue" class="metric-value">Starting</span></div><div class="metric"><span class="metric-label">Storage</span><span id="storageValue" class="metric-value">Persistent</span></div></div><div id="runtimeError" class="alert error hidden"></div></article>
          <article class="card"><div class="card-head"><div><h2>Quick actions</h2><p class="muted">Jump to the tools you use most.</p></div></div><a class="btn btn-primary" href="#pairing">Open pairing</a><br><a class="btn btn-secondary" href="#features" style="display:inline-block;margin-top:10px">View all features</a></article>
        </div>
      </section>
      <section id="pairing" class="section"><article class="card"><div class="card-head"><div><h2>Pair your WhatsApp account</h2><p class="muted">Choose one secure method. Keep this page open until the connected confirmation appears.</p></div></div><div class="method-grid"><div id="qrMethod" class="method"><h3>QR code</h3><p class="muted">Scan from WhatsApp Linked devices.</p><button id="qrButton" class="btn btn-primary" type="button">Use QR code</button></div><div id="codeMethod" class="method"><h3>Phone code</h3><p class="muted">Link using your international phone number.</p><button id="codeModeButton" class="btn btn-secondary" type="button">Use phone code</button></div></div><div id="pairingArea" class="pairing-area"><div id="qrPanel" class="qr-wrap"><div class="qr-placeholder">Select QR code and wait for the live code.</div></div><div id="codePanel" class="hidden"><div class="code-row"><input id="phone" placeholder="254712345678" inputmode="numeric" autocomplete="tel"><button id="requestCode" class="btn btn-primary" type="button">Get pairing code</button></div><div id="codeDisplay" class="code-display hidden" aria-live="polite"></div><button id="copyCode" class="btn btn-secondary hidden" type="button" style="margin-top:10px;width:100%">Copy pairing code</button></div><div id="pairingAlert" class="alert warn hidden"></div></div></article></section>
      <section id="features" class="section"><article class="card"><div class="card-head"><div><h2>Bot features</h2><p class="muted">Everything currently available in the Orbit Growth WhatsApp bot.</p></div></div><div class="feature-grid"><div class="feature"><div class="feature-icon">CS</div><h3>Customer support</h3><p class="muted">Prefixless greetings, FAQs, delivery, payments, refunds, cancellation, pricing, security, and support guidance.</p></div><div class="feature"><div class="feature-icon">OR</div><h3>Order lookup</h3><p class="muted">Find an order by order ID or list all customer orders using checkout email.</p></div><div class="feature"><div class="feature-icon">AD</div><h3>Advertising</h3><p class="muted">Owner-only scheduled adverts to selected groups with pacing, retries, and duplicate protection.</p></div><div class="feature"><div class="feature-icon">CH</div><h3>Channel automation</h3><p class="muted">Follow Orbit Growth channels and forward selected channel updates to enabled groups.</p></div><div class="feature"><div class="feature-icon">ST</div><h3>Persistent sessions</h3><p class="muted">Saved Baileys credentials and advert configuration survive ordinary restarts.</p></div><div class="feature"><div class="feature-icon">HL</div><h3>Health monitoring</h3><p class="muted">Use this dashboard or <code>/health</code> to monitor connection, readiness, and errors.</p></div></div></article></section>
      <section id="settings" class="section"><article class="card"><div class="card-head"><div><h2>Settings</h2><p class="muted">Your pairing preference is stored in the persistent auth directory.</p></div></div><div class="settings-grid"><div class="setting"><label for="modeSelect">Default pairing method</label><select id="modeSelect"><option value="qr">QR code</option><option value="code">Phone code</option></select><p class="muted">This selection is restored automatically after a restart.</p></div><div class="setting"><label>Session storage</label><div id="authDir" class="setting-value">Persistent auth directory</div><p class="muted">Keep the host volume attached so credentials are not lost.</p></div></div></article></section>
    </div>
  </main>
</div>
<div id="toast" class="toast hidden" role="status"></div>
<script>
(function(){
  var state={mode:'qr',connected:false};
  var $=function(id){return document.getElementById(id)};
  function showToast(message){var el=$('toast');el.textContent=message;el.classList.remove('hidden');clearTimeout(showToast.timer);showToast.timer=setTimeout(function(){el.classList.add('hidden')},3500)}
  function setAlert(message,type){var el=$('pairingAlert');el.textContent=message||'';el.className='alert '+(type||'warn')+(message?'':' hidden')}
  function setModeCards(){ $('qrMethod').classList.toggle('selected',state.mode==='qr'); $('codeMethod').classList.toggle('selected',state.mode==='code'); $('qrPanel').classList.toggle('hidden',state.mode!=='qr'); $('codePanel').classList.toggle('hidden',state.mode!=='code'); $('modeSelect').value=state.mode }
  function updateStatus(d){
    state.mode=d.mode||state.mode;state.connected=Boolean(d.connected);
    var label=state.connected?'Connected':(d.connection==='close'?'Retrying':(d.connection||'Connecting'));
    $('topStatus').textContent=label;$('topDot').className='dot '+(state.connected?'green':'amber');
    $('connectionBadge').innerHTML='<span class="dot '+(state.connected?'green':'amber')+'"></span>'+label;
    $('sessionValue').textContent=d.registered?'Linked':'Not linked';$('readyValue').textContent=d.ready?'Ready':'Starting';$('authDir').textContent=d.authDir||'Persistent auth directory';
    $('connectedBanner').classList.toggle('hidden',!state.connected);
    $('connectionMessage').textContent=state.connected?'Your bot is online and ready to handle messages.':(d.error||'Preparing a secure WhatsApp connection.');
    var error=$('runtimeError');error.textContent=d.error||'';error.classList.toggle('hidden',!d.error||state.connected);
    var qr=$('qrPanel');
    if(state.mode==='qr'){
      if(d.qr){qr.innerHTML='<img src="'+d.qr+'" alt="WhatsApp QR code">'}else{qr.innerHTML='<div class="qr-placeholder">Waiting for a fresh QR code from WhatsApp…</div>'}
    }
    var code=$('codeDisplay');if(d.code){code.textContent=d.code;code.classList.remove('hidden')}else if(!state.connected){code.classList.add('hidden')}
    $('pairingArea').classList.toggle('hidden',state.connected);setModeCards();
  }
  async function get(path,options){var request=options||{};var headers=Object.assign({'accept':'application/json'},request.headers||{});var response=await fetch(path,Object.assign({},request,{headers:headers}));var text=await response.text();var data={};try{data=text?JSON.parse(text):{}}catch(_){throw new Error(response.ok?'The pairing service returned an invalid response. Keep this page open and try again.':'The pairing service is temporarily unavailable. Keep this page open and try again in a few seconds.')}if(!response.ok)throw new Error(data.error||'Request failed');return data}
  async function copyPairingCode(){var value=$('codeDisplay').textContent.trim();if(!value)return;try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(value)}else{var input=document.createElement('textarea');input.value=value;input.setAttribute('readonly','');input.style.position='fixed';input.style.opacity='0';document.body.appendChild(input);input.select();if(!document.execCommand('copy'))throw new Error('copy failed');input.remove()}$('copyCode').textContent='Copied';showToast('Pairing code copied');setTimeout(function(){$('copyCode').textContent='Copy pairing code'},1800)}catch(_){$('copyCode').textContent='Select and copy';setAlert('Copy was blocked by this browser. Press and hold the code to copy it manually.','error');setTimeout(function(){$('copyCode').textContent='Copy pairing code'},2500)}}
  async function refresh(){try{var d=await get('/api/pairing/status');updateStatus(d)}catch(error){setAlert(error.message,'error')}}
  async function chooseMode(mode){try{var d=await get('/api/pairing/mode',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode:mode})});state.mode=d.mode;setAlert('Pairing mode saved. Waiting for WhatsApp…','warn');showToast('Pairing preference saved');await refresh()}catch(error){setAlert(error.message,'error')}}
  $('qrButton').addEventListener('click',function(){chooseMode('qr')});$('codeModeButton').addEventListener('click',function(){chooseMode('code')});$('modeSelect').addEventListener('change',function(){chooseMode(this.value)});
  $('requestCode').addEventListener('click',async function(){var button=$('requestCode');button.disabled=true;button.textContent='Waiting for WhatsApp…';setAlert('Connecting securely to WhatsApp. This can take a few seconds…','warn');try{var d=await get('/api/pairing/code',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({number:$('phone').value})});$('codeDisplay').textContent=d.code;$('codeDisplay').classList.remove('hidden');$('copyCode').classList.remove('hidden');setAlert(d.reused?'This active pairing code is still valid. Enter it in WhatsApp Linked devices.':'Enter this code in WhatsApp Linked devices. It expires in 60 seconds.','warn');showToast(d.reused?'Active pairing code restored':'Pairing code generated')}catch(error){setAlert(error.message,'error')}finally{button.disabled=false;button.textContent='Get pairing code'}});$('copyCode').addEventListener('click',copyPairingCode);
  setModeCards();refresh();setInterval(refresh,2000);
})();
</script>
</body>
</html>`
}

function createPairingServer({ getRuntime, onMode, requestPairingCode, port, host = '0.0.0.0', initialMode = 'qr', saveSettings, codeRequestTimeoutMs = DEFAULT_CODE_REQUEST_TIMEOUT_MS }) {
  if (typeof getRuntime !== 'function' || typeof onMode !== 'function' || typeof requestPairingCode !== 'function') throw new TypeError('Pairing server callbacks are required.')
  let mode = ['qr', 'code'].includes(initialMode) ? initialMode : 'qr'
  let qr = ''
  let code = ''
  let codeExpiresAt = 0
  let codeRequestInFlight = null
  let codeRequestPhone = ''
  let codeRequests = 0
  const persistMode = () => { if (typeof saveSettings === 'function') saveSettings({ pairingMode: mode }) }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/pairing')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(page()); return }
    if (req.method === 'GET' && url.pathname === '/health') { const runtime = getRuntime() || {}; json(res, 200, { ok: true, service: 'orbitgrowth-bot', ...runtime, ...runtimeTelemetry(runtime) }); return }
    if (req.method === 'GET' && url.pathname === '/api/pairing/status') {
      const runtime = getRuntime() || {}
      const qrData = mode === 'qr' && qr && !runtime.connected ? await QRCode.toDataURL(qr, { width: 320, margin: 1 }) : ''
      json(res, 200, { ok: true, mode, connection: runtime.connection || 'starting', connected: Boolean(runtime.connected), registered: Boolean(runtime.registered), ready: Boolean(runtime.ready), error: runtime.error || '', authDir: runtime.authDir || '', ...runtimeTelemetry(runtime), qr: qrData, code: mode === 'code' && Date.now() < codeExpiresAt ? code : '', codeExpiresAt })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') { json(res, 200, { ok: true, pairingMode: mode, persistent: typeof saveSettings === 'function' }); return }
    if (req.method === 'POST' && url.pathname === '/api/pairing/mode') {
      try {
        const body = await readJson(req)
        if (!['qr', 'code'].includes(body.mode)) return json(res, 400, { ok: false, error: 'Choose QR code or phone code.' })
        const runtime = getRuntime() || {}
        if (runtime.connected || runtime.registered) return json(res, 409, { ok: false, error: 'WhatsApp is already connected. Disconnect the saved session before pairing again.' })
        mode = body.mode; code = ''; codeExpiresAt = 0; codeRequests = 0; persistMode(); await onMode(mode); json(res, 200, { ok: true, mode })
      } catch (error) { json(res, error.statusCode || 500, { ok: false, error: error.message || 'Could not select pairing mode.' }) }
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/pairing/code') {
      try {
        if (mode !== 'code') return json(res, 409, { ok: false, error: 'Select phone-code mode first.' })
        const body = await readJson(req)
        const phone = String(body.number || '').replace(/\D/g, '')
        if (phone.length < 8 || phone.length > 15) return json(res, 400, { ok: false, error: 'Enter an international number with country code, for example 254712345678.' })
        const runtime = getRuntime() || {}
        if (runtime.connected || runtime.registered) return json(res, 409, { ok: false, error: 'WhatsApp is already connected.' })
        if (code && Date.now() < codeExpiresAt) return json(res, 200, { ok: true, reused: true, code, expiresInSeconds: Math.max(0, Math.ceil((codeExpiresAt - Date.now()) / 1000)) })
        if (codeRequestInFlight) {
          if (phone !== codeRequestPhone) return json(res, 409, { ok: false, error: 'A pairing request for another number is already in progress. Wait for it to finish, then try again.' })
          const result = await codeRequestInFlight
          return json(res, 200, { ...result, reused: true })
        }
        if (codeRequests >= 4) return json(res, 429, { ok: false, error: 'Too many code attempts. Wait for the current pairing window to expire or switch to QR mode.' })
        codeRequestPhone = phone
        codeRequests += 1
        codeRequestInFlight = (async () => {
          let timer
          try {
            const request = Promise.resolve().then(() => requestPairingCode(phone))
            const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('WhatsApp did not respond with a pairing code in time. Retry once the connection is ready.')), codeRequestTimeoutMs) })
            code = String(await Promise.race([request, timeout])); codeExpiresAt = Date.now() + 60_000
          } finally {
            clearTimeout(timer)
          }
          return { ok: true, code, expiresInSeconds: 60 }
        })()
        const result = await codeRequestInFlight
        json(res, 200, result)
      } catch (error) {
        const detail = String(error.message || '')
        const message = /405/.test(detail) ? 'WhatsApp pairing is still initializing. Wait for the pairing page to show ready, then try again.' : /428/.test(detail) ? 'WhatsApp is restarting the pairing handshake. Wait a few seconds, then try again.' : detail || 'WhatsApp did not confirm the pairing request. Try QR mode or retry later.'
        json(res, 502, { ok: false, error: message })
      }
      finally { codeRequestInFlight = null; codeRequestPhone = '' }
      return
    }
    json(res, 404, { ok: false, error: 'Not found.' })
  })
  return { server, setMode: value => { if (['qr', 'code'].includes(value)) mode = value }, setQr: value => { qr = value || '' }, getMode: () => mode, listen: () => new Promise((resolve, reject) => { const onError = error => { server.off('listening', onListening); if (error.code === 'EADDRINUSE') error.message = `Port ${port} is already in use; run one Orbitgrowth process per port.`; reject(error) }; const onListening = () => { server.off('error', onError); resolve(server.address()) }; server.once('error', onError); server.once('listening', onListening); server.listen(port, host) }) }
}

module.exports = { createPairingServer }
