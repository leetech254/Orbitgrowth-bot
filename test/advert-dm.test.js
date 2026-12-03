'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { test } = require('node:test')
const advert = require('../commands/advert')

function socket() {
  const sent = []
  return {
    sent,
    groupFetches: 0,
    user: { id: '254700000000@s.whatsapp.net' },
    async groupFetchAllParticipating() {
      this.groupFetches += 1
      return {
        '111@g.us': { subject: 'Sales Group', participants: [] },
        '222@g.us': { subject: 'Support Group', participants: [] }
      }
    },
    async sendMessage(chatId, payload) {
      sent.push({ chatId, payload })
      return { key: { id: String(sent.length) } }
    }
  }
}

function restore(file, original) {
  if (original === null) fs.rmSync(file, { force: true })
  else fs.writeFileSync(file, original)
}

test('owner DM can list groups and configure one by list number', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    const sock = socket()
    const dm = { key: { remoteJid: '254700000000@s.whatsapp.net' }, message: { conversation: '.advert' } }
    const context = { isOwnerOrSudoCheck: true, isGroup: false }

    await advert.advertCommand(sock, dm.key.remoteJid, dm, '.advert groups', context)
    assert.match(sock.sent.at(-1).payload.text, /Sales Group/)
    assert.match(sock.sent.at(-1).payload.text, /Support Group/)

    await advert.advertCommand(sock, dm.key.remoteJid, dm, '.advert set 1 1h | Buy now', context)
    assert.equal(advert.loadState().groups['111@g.us'].message, 'Buy now')
    assert.equal(advert.loadState().groups['111@g.us'].enabled, false)

    await advert.advertCommand(sock, dm.key.remoteJid, dm, '.advert on 1', context)
    assert.equal(advert.loadState().groups['111@g.us'].enabled, true)

    await advert.advertCommand(sock, dm.key.remoteJid, dm, '.advert clear 111@g.us', context)
    assert.equal(advert.loadState().groups['111@g.us'], undefined)
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM advert status resolves and saves missing group names', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Sales advert' },
      '222@g.us': { enabled: false, intervalMs: 7200000, message: 'Support advert' }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert status' } }
    await advert.advertCommand(sock, chatId, message, '.advert status', { isOwnerOrSudoCheck: true, isGroup: false })
    const output = sock.sent.at(-1).payload.text
    assert.match(output, /\*Sales Group\*/)
    assert.match(output, /\*Support Group\*/)
    assert.equal(sock.groupFetches, 1)
    assert.equal(advert.loadState().groups['111@g.us'].groupName, 'Sales Group')
    assert.equal(advert.loadState().groups['222@g.us'].groupName, 'Support Group')
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM schedule lists active adverts and next broadcast times', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    const nextAt = Date.now() + 60 * 60 * 1000
    advert.saveState({ version: 1, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Active advert', nextAt, lastDelivery: 'sent', sentCount: 2 },
      '222@g.us': { enabled: false, intervalMs: 3600000, message: 'Paused advert', nextAt }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert schedule' } }
    await advert.advertCommand(sock, chatId, message, '.advert schedule', { isOwnerOrSudoCheck: true, isGroup: false })
    const output = sock.sent.at(-1).payload.text
    assert.match(output, /ACTIVE ADVERT SCHEDULE/)
    assert.match(output, /Configured group/)
    assert.match(output, /111@g\.us/)
    assert.match(output, /Type: \*Text\*/)
    assert.match(output, /Next broadcast:/)
    assert.doesNotMatch(output, /222@g\.us/)
    assert.ok(Array.isArray(sock.sent.at(-1).payload.buttons))
    assert.equal(sock.groupFetches, 0)
  } finally {
    if (original === null) fs.rmSync(advert.SETTINGS_PATH, { force: true })
    else fs.writeFileSync(advert.SETTINGS_PATH, original)
  }
})

test('owner DM settings shows persistent advert policy and quick actions', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, channelJids: ['777@newsletter'], channelForwardingEnabled: true, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Active advert' },
      '222@g.us': { enabled: false, intervalMs: 7200000, message: 'Paused advert' }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert settings' } }
    await advert.advertCommand(sock, chatId, message, '.advert settings', { isOwnerOrSudoCheck: true, isGroup: false })
    const output = sock.sent.at(-1).payload.text
    assert.match(output, /ADVERTISING SETTINGS/)
    assert.match(output, /Configured groups: \*2\*/)
    assert.match(output, /Enabled: \*1\*/)
    assert.match(output, /Paused: \*1\*/)
    assert.match(output, /Channel forwarding: \*ON/)
    assert.match(output, /Interval range: \*10m–30d\*/)
    assert.deepEqual(sock.sent.at(-1).payload.buttons.map(button => button.buttonId), ['.advert groups', '.advert schedule', '.advert channel status'])
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM clear removes all group adverts but preserves channel settings', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, channelJids: ['777@newsletter'], channelForwardingEnabled: true, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Text advert' },
      '222@g.us': { enabled: false, intervalMs: 7200000, message: 'Paused advert' }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert clear' } }
    await advert.advertCommand(sock, chatId, message, '.advert clear', { isOwnerOrSudoCheck: true, isGroup: false })
    const state = advert.loadState()
    assert.deepEqual(state.groups, {})
    assert.deepEqual(state.channelJids, ['777@newsletter'])
    assert.match(sock.sent.at(-1).payload.text, /Cleared \*2\* advert configuration/)
  } finally {
    if (original === null) fs.rmSync(advert.SETTINGS_PATH, { force: true })
    else fs.writeFileSync(advert.SETTINGS_PATH, original)
  }
})


test('owner DM edit lists configured adverts with names, IDs, type, state, and preview', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Buy now', nextAt: Date.now() },
      '222@g.us': { enabled: false, intervalMs: 7200000, message: 'Support offer' }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert edit' } }
    await advert.advertCommand(sock, chatId, message, '.advert edit', { isOwnerOrSudoCheck: true, isGroup: false })
    const output = sock.sent.at(-1).payload.text
    assert.match(output, /EDIT ADVERTS/)
    assert.match(output, /Configured group/)
    assert.match(output, /111@g\.us/)
    assert.match(output, /Type: \*Text\* \| Status: \*ON\*/)
    assert.match(output, /Buy now/)
    assert.ok(Array.isArray(sock.sent.at(-1).payload.buttons))
    assert.equal(sock.groupFetches, 0)
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM single edit updates text and interval while preserving enabled state', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, groups: {
      '111@g.us': { enabled: true, intervalMs: 3600000, message: 'Old text', nextAt: Date.now(), sentCount: 4 }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert edit 1 2h | New text' } }
    await advert.advertCommand(sock, chatId, message, '.advert edit 1 2h | New text', { isOwnerOrSudoCheck: true, isGroup: false })
    const config = advert.loadState().groups['111@g.us']
    assert.equal(config.message, 'New text')
    assert.equal(config.intervalMs, 7200000)
    assert.equal(config.enabled, true)
    assert.equal(config.sentCount, 4)
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM can edit a saved full group ID without fetching group metadata', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ version: 1, groups: {
      '111@g.us': { enabled: false, intervalMs: 3600000, message: 'Old text', groupName: 'Saved Sales', nextAt: Date.now() }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const message = { key: { remoteJid: chatId }, message: { conversation: '.advert edit 111@g.us 2h | New text' } }
    await advert.advertCommand(sock, chatId, message, '.advert edit 111@g.us 2h | New text', { isOwnerOrSudoCheck: true, isGroup: false })
    const config = advert.loadState().groups['111@g.us']
    assert.equal(config.message, 'New text')
    assert.equal(config.groupName, 'Saved Sales')
    assert.equal(sock.groupFetches, 0)
  } finally {
    restore(advert.SETTINGS_PATH, original)
  }
})

test('owner DM on and off without a target controls every configured advert group', async () => {
  const original = fs.existsSync(advert.SETTINGS_PATH) ? fs.readFileSync(advert.SETTINGS_PATH) : null
  try {
    fs.rmSync(advert.SETTINGS_PATH, { force: true })
    advert.saveState({ groups: {
      '111@g.us': { enabled: false, intervalMs: 3600000, message: 'One' },
      '222@g.us': { enabled: false, intervalMs: 7200000, message: 'Two' }
    } })
    const sock = socket()
    const chatId = '254700000000@s.whatsapp.net'
    const dm = { key: { remoteJid: chatId }, message: { conversation: '.advert on' } }
    await advert.advertCommand(sock, chatId, dm, '.advert on', { isOwnerOrSudoCheck: true, isGroup: false })
    assert.equal(advert.loadState().groups['111@g.us'].enabled, true)
    assert.equal(advert.loadState().groups['222@g.us'].enabled, true)
    await advert.advertCommand(sock, chatId, dm, '.advert off', { isOwnerOrSudoCheck: true, isGroup: false })
    assert.equal(advert.loadState().groups['111@g.us'].enabled, false)
    assert.equal(advert.loadState().groups['222@g.us'].enabled, false)
  } finally {
    if (original === null) fs.rmSync(advert.SETTINGS_PATH, { force: true })
    else fs.writeFileSync(advert.SETTINGS_PATH, original)
  }
})
