'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { isWritableDirectory, resolveAuthDir } = require('../lib/storagePaths')
const { createPairingServer } = require('../lib/pairingServer')

test('auth storage falls back from a stale hosted /app path to a writable project path', () => {
  const root = path.join(os.tmpdir(), `orbit-auth-${process.pid}`)
  assert.equal(resolveAuthDir({ PORT: '8000', P_SERVER_UUID: 'server', AUTH_DIR: '/app/auth', PWD: root }), path.resolve('auth'))
  assert.equal(isWritableDirectory(root), true)
})

test('pairing server exposes health and does not leak QR or codes through health', async () => {
  const server = createPairingServer({ port: 0, getRuntime: () => ({ connection: 'connecting', ready: true, connected: false, registered: false }), onMode: async () => {}, requestPairingCode: async () => 'ABCD-1234' })
  const address = await server.listen()
  const get = pathname => new Promise((resolve, reject) => http.get({ port: address.port, path: pathname }, response => { let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode, body })) }).on('error', reject))
  try {
    const health = await get('/health')
    assert.equal(health.status, 200)
    assert.equal(JSON.parse(health.body).ok, true)
    assert.equal(JSON.parse(health.body).qr, undefined)
    const page = await get('/pairing')
    assert.equal(page.status, 200)
    assert.match(page.body, /Orbit Growth WhatsApp pairing/)
  } finally { await new Promise(resolve => server.server.close(resolve)) }
})

test('pairing server rejects duplicate port binding with a useful error', async () => {
  const first = http.createServer().listen(0)
  await new Promise(resolve => first.once('listening', resolve))
  const port = first.address().port
  const second = createPairingServer({ port, getRuntime: () => ({}), onMode: async () => {}, requestPairingCode: async () => 'code' })
  await assert.rejects(second.listen(), /already in use/)
  await new Promise(resolve => first.close(resolve))
})
