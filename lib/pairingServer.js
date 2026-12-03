'use strict'

const http = require('node:http')
const { URL } = require('node:url')
const QRCode = require('qrcode')

const MAX_BODY_BYTES = 4096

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

function page() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orbit Growth pairing</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;color:#17202a}button,input{font:inherit;padding:.65rem;margin:.25rem 0}button{cursor:pointer}.card{border:1px solid #d7dde3;border-radius:12px;padding:1rem;margin:1rem 0}#qr{max-width:320px;display:block;margin:1rem auto}pre{white-space:pre-wrap;word-break:break-word;background:#f4f6f8;padding:1rem;border-radius:8px}</style></head><body><h1>Orbit Growth WhatsApp pairing</h1><p id="status">Starting…</p><div class="card"><button onclick="mode('qr')">Use QR</button><button onclick="mode('code')">Use phone code</button><div id="codeBox" hidden><input id="phone" placeholder="254712345678" inputmode="numeric"><button onclick="requestCode()">Get pairing code</button><pre id="code"></pre></div><img id="qr" alt="WhatsApp QR code" hidden></div><p>Keep this page open until the bot reports connected. Saved credentials remain in the configured AUTH_DIR.</p><script>async function get(){const r=await fetch('/api/pairing/status');const d=await r.json();document.querySelector('#status').textContent=(d.connected?'Connected':d.connection||'Starting')+(d.error?' — '+d.error:'');const q=document.querySelector('#qr');q.hidden=!d.qr;q.src=d.qr||'';if(d.code)document.querySelector('#code').textContent=d.code;if(d.mode==='code')document.querySelector('#codeBox').hidden=false}async function mode(m){await fetch('/api/pairing/mode',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode:m})});document.querySelector('#codeBox').hidden=m!=='code';get()}async function requestCode(){const number=document.querySelector('#phone').value;const r=await fetch('/api/pairing/code',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({number})});const d=await r.json();document.querySelector('#code').textContent=d.code||d.error||'No code returned';get()}get();setInterval(get,2000)</script></body></html>`
}

function createPairingServer({ getRuntime, onMode, requestPairingCode, port, host = '0.0.0.0' }) {
  if (typeof getRuntime !== 'function' || typeof onMode !== 'function' || typeof requestPairingCode !== 'function') throw new TypeError('Pairing server callbacks are required.')
  let mode = ''
  let qr = ''
  let code = ''
  let codeExpiresAt = 0
  let codeInFlight = false
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/pairing')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(page()); return }
    if (req.method === 'GET' && url.pathname === '/health') { json(res, 200, { ok: true, service: 'orbitgrowth-bot', ...getRuntime() }); return }
    if (req.method === 'GET' && url.pathname === '/api/pairing/status') {
      const runtime = getRuntime() || {}
      const qrData = mode === 'qr' && qr && !runtime.connected ? await QRCode.toDataURL(qr, { width: 320, margin: 1 }) : ''
      json(res, 200, { ok: true, mode, connection: runtime.connection || 'starting', connected: Boolean(runtime.connected), registered: Boolean(runtime.registered), ready: Boolean(runtime.ready), error: runtime.error || '', qr: qrData, code: mode === 'code' && Date.now() < codeExpiresAt ? code : '', codeExpiresAt })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/pairing/mode') {
      try {
        const body = await readJson(req)
        if (!['qr', 'code'].includes(body.mode)) return json(res, 400, { ok: false, error: 'Choose qr or code.' })
        const runtime = getRuntime() || {}
        if (runtime.connected || runtime.registered) return json(res, 409, { ok: false, error: 'This bot is already linked; its saved session is active.' })
        mode = body.mode; code = ''; codeExpiresAt = 0; await onMode(mode); json(res, 200, { ok: true, mode })
      } catch (error) { json(res, error.statusCode || 500, { ok: false, error: error.message || 'Could not select pairing mode.' }) }
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/pairing/code') {
      try {
        if (mode !== 'code') return json(res, 409, { ok: false, error: 'Select phone-code mode first.' })
        if (codeInFlight) return json(res, 429, { ok: false, error: 'A pairing-code request is already in progress.' })
        const body = await readJson(req)
        const phone = String(body.number || '').replace(/\D/g, '')
        if (phone.length < 8 || phone.length > 15) return json(res, 400, { ok: false, error: 'Enter an international number with country code, for example 254712345678.' })
        const runtime = getRuntime() || {}
        if (!runtime.ready || runtime.connected || runtime.registered) return json(res, 409, { ok: false, error: runtime.connected || runtime.registered ? 'This bot is already linked.' : 'WhatsApp is not ready yet.' })
        codeInFlight = true
        code = String(await requestPairingCode(phone)); codeExpiresAt = Date.now() + 60_000
        json(res, 200, { ok: true, code, expiresInSeconds: 60 })
      } catch (error) { json(res, 502, { ok: false, error: 'WhatsApp did not confirm the pairing request. Try QR mode or retry later.' }) }
      finally { codeInFlight = false }
      return
    }
    json(res, 404, { ok: false, error: 'Not found.' })
  })
  return { server, setMode: value => { mode = value }, setQr: value => { qr = value || '' }, getMode: () => mode, listen: () => new Promise((resolve, reject) => { const onError = error => { server.off('listening', onListening); if (error.code === 'EADDRINUSE') error.message = `Port ${port} is already in use; run one Orbitgrowth process per port.`; reject(error) }; const onListening = () => { server.off('error', onError); resolve(server.address()) }; server.once('error', onError); server.once('listening', onListening); server.listen(port, host) }) }
}

module.exports = { createPairingServer }
