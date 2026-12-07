'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const orbit = require('../commands/orbitGrowth')
const { createOrbitGrowthSettings } = require('../lib/orbitGrowthSettings')

function fakeSocket() {
  const sent = []
  return {
    sent,
    async sendMessage(chatId, payload, options) {
      sent.push({ chatId, payload, options })
      return { key: { id: String(sent.length) } }
    }
  }
}

function withEnvironment(values, callback) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return Promise.resolve().then(callback).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function fakeResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test('Orbit Growth command parser accepts configured and prefixless forms with whitespace', () => {
  assert.deepEqual(orbit.parseCommand('.orbit   order   OG-123', { prefix: '.' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCommand('!   orbit reply T-4 | Done', { prefix: '!' }), { action: 'reply', rest: 'T-4 | Done' })
  assert.deepEqual(orbit.parseCommand('orbit order OG-123', { prefix: '' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCommand('order OG-123', { prefix: '!' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCommand('check my order OG-123', { prefix: '!' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCommand('order all', { prefix: '!' }), { action: 'orders', rest: '' })
  assert.deepEqual(orbit.parseCommand('order all lee@example.com', { prefix: '!' }), { action: 'orders', rest: 'lee@example.com' })
  assert.deepEqual(orbit.parseCommand('check all orders for customer email lee@example.com', { prefix: '!' }), { action: 'orders', rest: 'lee@example.com' })
  assert.deepEqual(orbit.parseCommand('my order 24', { prefix: '!' }), { action: 'order', rest: '24' })
  assert.deepEqual(orbit.parseCommand('order #24', { prefix: '!' }), { action: 'order', rest: '24' })
  assert.deepEqual(orbit.parseCommand('order number 24', { prefix: '!' }), { action: 'order', rest: '24' })
  assert.deepEqual(orbit.parseCommand('check all my orders', { prefix: '!' }), { action: 'orders', rest: '' })
  assert.deepEqual(orbit.parseCommand('all', { prefix: '!' }), { action: 'orders', rest: '' })
  assert.deepEqual(orbit.parseCommand('All orders', { prefix: '!' }), { action: 'orders', rest: '' })
  assert.deepEqual(orbit.parseCommand('where is my order 24', { prefix: '!' }), { action: 'order', rest: '24' })
  assert.deepEqual(orbit.parseCommand('OG-12345', { prefix: '!' }), { action: 'order', rest: 'OG-12345' })
  assert.deepEqual(orbit.parseCommand('#OG-12345', { prefix: '!' }), { action: 'order', rest: 'OG-12345' })
  assert.deepEqual(orbit.parseCommand('My order OG-CAN was canceled', { prefix: '!' }), { action: 'order', rest: 'OG-CAN' })
  assert.deepEqual(orbit.parseCommand('Order OG-DEL was delivered', { prefix: '!' }), { action: 'order', rest: 'OG-DEL' })
  assert.deepEqual(orbit.parseCommand('where is my order', { prefix: '!' }), { action: 'order', rest: '' })
  assert.deepEqual(orbit.parseCommand('orders lee@example.com', { prefix: '!' }), { action: 'orders', rest: 'lee@example.com' })
  assert.deepEqual(orbit.parseCommand('orbit growth order OG-123', { prefix: '!' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCommand('support reply T-4 | Done', { prefix: '!' }), { action: 'reply', rest: 'T-4 | Done' })
  assert.deepEqual(orbit.parsePrefixlessControl('orbit growth ON', { prefix: '!' }), { action: 'on' })
  assert.deepEqual(orbit.parsePrefixlessControl('orbitgrowth off', { prefix: '.' }), { action: 'off' })
  assert.deepEqual(orbit.parsePrefixlessControl('.orbit growth status', { prefix: '.' }), { action: 'status' })
  assert.deepEqual(orbit.parseCommand('orbit growth off', { prefix: 'none' }), { action: 'off' })
  assert.deepEqual(orbit.parseCommand('!!   orbit   order   OG-123', { prefix: '!!' }), { action: 'order', rest: 'OG-123' })
  assert.deepEqual(orbit.parseCustomerQuestion('Where is my order?'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('Where is my order OG-12345?'), { topic: 'order_status', orderId: 'OG-12345' })
  assert.deepEqual(orbit.parseCustomerQuestion('My order has not been delivered'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('My order was cancelled'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('Has my order been fulfilled?'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('My order failed'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('Is my order filled?'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('How do M-Pesa payments work?'), { topic: 'payment' })
  assert.deepEqual(orbit.parseCustomerQuestion('Do I need to share my password?'), { topic: 'security' })
  assert.deepEqual(orbit.parseCustomerQuestion('Hello, what can you help me with?'), { topic: 'welcome' })
  assert.deepEqual(orbit.parseCustomerQuestion('Good morning, where is my order?'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('Hi, I need help with my order'), { topic: 'support' })
  assert.deepEqual(orbit.parseCustomerQuestion('Can I cancel my order?'), { topic: 'cancellation', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('My cancellation failed'), { topic: 'support_followup', question: 'My cancellation failed' })
  assert.deepEqual(orbit.parseCustomerQuestion('My refund failed'), { topic: 'support_followup', question: 'My refund failed' })
  assert.deepEqual(orbit.parseCustomerQuestion('hbdbsbdsbbsbs'), { topic: 'unclear' })
  assert.deepEqual(orbit.parseCustomerQuestion('Gggggg'), { topic: 'unclear' })
  assert.deepEqual(orbit.parseCustomerQuestion('QwErTyUiOp'), { topic: 'unclear' })
  assert.deepEqual(orbit.parseCustomerQuestion('idk'), { topic: 'unclear' })
  assert.deepEqual(orbit.parseCustomerQuestion('???'), { topic: 'unclear' })
  for (const greeting of ['yo', 'yoo', 'yoh', 'hii', 'hiya', 'heyyo', 'hallo', 'helo', 'holla', 'hiee', 'oyaa', 'oya', 'sup', 'wassup', "what's up", 'howdy', 'good day', 'morning', 'mornin', 'habari', 'mambo vipi', 'sasa hivi', 'niaje', 'uko aje', 'vipi', 'jambo', 'salama', 'salam', 'salaam', 'asalamualaikum', 'sawubona', 'sanibonani', 'hey there', 'yo there', 'how far', 'big up', 'sharp sharp', 'eish']) {
    assert.deepEqual(orbit.parseCustomerQuestion(greeting), { topic: 'welcome' })
  }
  for (const acknowledgement of ['ok', 'okay', 'got it', 'understood', 'noted', 'sure', 'yes', 'yep', 'alright', 'sounds good', 'no worries', 'sawa', 'sawa sawa', 'sawa basi', 'poa', 'poa sana', 'fiti', 'safi', 'nimeelewa', 'nimekupata', 'nimeget', 'wagwan', 'wagwam', 'wagwan bro', 'wagwan fam', "what's good", 'how is it going']) {
    assert.deepEqual(orbit.parseCustomerQuestion(acknowledgement), { topic: 'acknowledgement' })
  }
  assert.deepEqual(orbit.parseCustomerQuestion('Thanks for your help!'), { topic: 'thanks' })
  assert.deepEqual(orbit.parseCustomerQuestion('Thank you so much'), { topic: 'thanks' })
  for (const gratitude of ['thx', 'thnx', 'tysm', 'thank u', 'much obliged', 'I appreciate your help', 'I’m grateful', 'you’re the best', 'cheers', 'big thanks', 'thanks a million', 'I owe you one', 'you’ve been helpful', 'asante sana', 'ahsante', 'shukran', 'nashukuru', 'okay, thanks', 'perfect, thanks']) {
    assert.deepEqual(orbit.parseCustomerQuestion(gratitude), { topic: 'thanks' })
  }
  assert.deepEqual(orbit.parseCustomerQuestion('Thanks, but my order failed'), { topic: 'order_status', orderId: null })
  assert.deepEqual(orbit.parseCustomerQuestion('Can you help me?'), { topic: 'support' })
  assert.deepEqual(orbit.parseCustomerQuestion('What features can I use?'), { topic: 'features' })
  assert.deepEqual(orbit.parseCustomerQuestion('Show all customer options'), { topic: 'features' })
  assert.deepEqual(orbit.parseCustomerQuestion('How do I place an order?'), { topic: 'ordering' })
  assert.deepEqual(orbit.parseCustomerQuestion('What social media services do you offer?'), { topic: 'services' })
  assert.deepEqual(orbit.parseCustomerQuestion('How do I sign up?'), { topic: 'account' })
  assert.deepEqual(orbit.parseCustomerQuestion('How do I top up my wallet?'), { topic: 'wallet' })
  assert.deepEqual(orbit.parseCustomerQuestion('What is Lee Tech?'), { topic: 'about' })
  assert.deepEqual(orbit.parseCustomerQuestion('Orbit Growth'), { topic: 'about' })
  assert.deepEqual(orbit.parseCustomerQuestion('SMM services'), { topic: 'services' })
  assert.deepEqual(orbit.parseCustomerQuestion('My wallet top up failed'), { topic: 'support_followup', question: 'My wallet top up failed' })
  assert.deepEqual(orbit.parseCustomerQuestion('Why was my payment charged but my order is still not working?'), { topic: 'support_followup', question: 'Why was my payment charged but my order is still not working' })
  assert.equal(orbit.parsePrefixlessRequest('Where is my order?'), null)
  assert.deepEqual(orbit.parsePendingCustomerInput('customer', '24'), null)
})

test('owner/sudo can toggle Orbit Growth without a prefix and customer lookups pause safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-growth-settings-'))
  const filePath = path.join(root, 'settings.json')
  const settings = createOrbitGrowthSettings({ filePath })
  const sock = fakeSocket()
  const jid = '254700000001@s.whatsapp.net'
  const message = { key: { remoteJid: jid }, message: { conversation: 'orbit growth off' } }
  const originalFetch = global.fetch
  let called = false
  global.fetch = async () => { called = true; return fakeResponse({ order: { orderId: 'OG-1' } }) }
  try {
    assert.equal(settings.isEnabled(), true)
    await orbit.orbitGrowthCommand(sock, jid, message, 'orbit growth off', { isOwnerOrSudoCheck: false, isGroup: false, prefix: '!', settings })
    assert.equal(settings.isEnabled(), true)
    assert.match(sock.sent.at(-1).payload.text, /Only the bot owner or sudo/i)

    await orbit.orbitGrowthCommand(sock, jid, message, 'orbit growth off', { isOwnerOrSudoCheck: true, isGroup: false, prefix: '!', settings })
    assert.equal(settings.isEnabled(), false)
    assert.equal(createOrbitGrowthSettings({ filePath }).isEnabled(), false)

    const customerMessage = { key: { remoteJid: jid }, message: { conversation: 'order OG-1' } }
    await orbit.orbitGrowthCommand(sock, jid, customerMessage, 'order OG-1', { isGroup: false, prefix: '!', settings })
    assert.equal(called, false)
    assert.match(sock.sent.at(-1).payload.text, /Thanks for contacting \*Orbit Growth Support\*/)
    assert.match(sock.sent.at(-1).payload.text, /temporarily paused/i)
    assert.match(sock.sent.at(-1).payload.text, /Join our WhatsApp channel/i)

    await orbit.orbitGrowthCommand(sock, jid, message, 'orbit growth on', { isOwnerOrSudoCheck: true, isGroup: false, prefix: '!', settings })
    assert.equal(settings.isEnabled(), true)
  } finally {
    global.fetch = originalFetch
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('owner can customize persistent greeting-category responses', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-growth-greetings-'))
  const filePath = path.join(root, 'settings.json')
  const settings = createOrbitGrowthSettings({ filePath })
  const ownerJid = '254700000001@s.whatsapp.net'
  const ownerSock = fakeSocket()
  const ownerMessage = { key: { remoteJid: ownerJid }, message: { conversation: '.orbit greeting' } }
  try {
    await orbit.orbitGrowthCommand(ownerSock, ownerJid, ownerMessage, '.orbit greeting', { isOwnerOrSudoCheck: true, isGroup: false, prefix: '.', settings })
    assert.match(ownerSock.sent.at(-1).payload.text, /CUSTOMER GREETING RESPONSES/)
    assert.match(ownerSock.sent.at(-1).payload.text, /acknowledgement/)

    await orbit.orbitGrowthCommand(ownerSock, ownerJid, ownerMessage, '.orbit greeting set thanks | Karibu sana — Orbit Growth Support is happy to help.', { isOwnerOrSudoCheck: true, isGroup: false, prefix: '.', settings })
    assert.equal(settings.getGreetingResponses().thanks, 'Karibu sana — Orbit Growth Support is happy to help.')
    assert.equal(createOrbitGrowthSettings({ filePath }).getGreetingResponses().thanks, 'Karibu sana — Orbit Growth Support is happy to help.')

    const customerJid = '254700000002@s.whatsapp.net'
    const customerSock = fakeSocket()
    const customerMessage = { key: { remoteJid: customerJid }, message: { conversation: 'Thanks' } }
    await orbit.orbitGrowthCommand(customerSock, customerJid, customerMessage, 'Thanks', { isGroup: false, prefix: '.', settings })
    assert.match(customerSock.sent.at(-1).payload.text, /Karibu sana/)

    await orbit.orbitGrowthCommand(ownerSock, ownerJid, ownerMessage, '.orbit greeting reset thanks', { isOwnerOrSudoCheck: true, isGroup: false, prefix: '.', settings })
    assert.match(settings.getGreetingResponses().thanks, /You’re welcome/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('customer support help is prefixless while owner help shows owner prefixes', async () => {
  const jid = '254700000001@s.whatsapp.net'
  const message = { key: { remoteJid: jid }, message: { conversation: 'help' } }
  const customerSock = fakeSocket()
  await orbit.orbitGrowthCommand(customerSock, jid, message, '.orbit help', { isGroup: false, prefix: '.', isOwnerOrSudoCheck: false })
  const customerHelp = customerSock.sent.at(-1).payload.text
  assert.match(customerHelp, /• order <order ID>/)
  assert.doesNotMatch(customerHelp, /\.orbit order/)
  assert.doesNotMatch(customerHelp, /\.reply/)

  const ownerSock = fakeSocket()
  await orbit.orbitGrowthCommand(ownerSock, jid, message, '.orbit help', { isGroup: false, prefix: '.', isOwnerOrSudoCheck: true })
  const ownerHelp = ownerSock.sent.at(-1).payload.text
  assert.match(ownerHelp, /• \.orbit order <order ID>/)
  assert.match(ownerHelp, /• \.orbit reply/)
})

test('customer feature discovery lists every customer-safe capability without owner controls', async () => {
  const jid = '254700000096@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'What can you do?' } }
  await orbit.orbitGrowthCommand(sock, jid, message, 'What can you do?', { isGroup: false, prefix: '.' })
  const reply = sock.sent.at(-1).payload.text
  assert.match(reply, /Order lookup/i)
  assert.match(reply, /All orders/i)
  assert.match(reply, /Payments and wallet/i)
  assert.match(reply, /Refunds and cancellation/i)
  assert.match(reply, /Support follow-up/i)
  assert.doesNotMatch(reply, /advert/i)
  assert.doesNotMatch(reply, /\.orbit/i)
})

test('common service, ordering, account, and wallet questions receive dedicated guidance', async () => {
  const cases = [
    ['What social media services do you offer?', /service catalogue/i],
    ['How do I place an order?', /place an order/i],
    ['How do I sign up?', /register, sign in/i],
    ['How do I top up my wallet?', /wallet and payment options/i]
  ]
  for (const [index, [question, expected]] of cases.entries()) {
    const jid = `2547000000${String(index + 10).padStart(2, '0')}@s.whatsapp.net`
    const sock = fakeSocket()
    const message = { key: { remoteJid: jid }, message: { conversation: question } }
    await orbit.orbitGrowthCommand(sock, jid, message, question, { isGroup: false, prefix: '.' })
    const reply = sock.sent.at(-1).payload.text
    assert.match(reply, expected)
    assert.doesNotMatch(reply, /support ticket/i)
  }
})

test('Lee Tech, Orbit Growth, and SMM aliases receive brand-aware guidance', async () => {
  for (const [question, expected] of [['What is Lee Tech?', /Lee Tech.*Orbit Growth.*SMM/i], ['Orbit Growth', /Lee Tech.*Orbit Growth.*SMM/i], ['SMM services', /service catalogue/i]]) {
    const jid = `2547000001${question.length}@s.whatsapp.net`
    const sock = fakeSocket()
    const message = { key: { remoteJid: jid }, message: { conversation: question } }
    await orbit.orbitGrowthCommand(sock, jid, message, question, { isGroup: false, prefix: '.' })
    assert.match(sock.sent.at(-1).payload.text, expected)
  }
})

test('unknown customer messages receive natural prefixless guidance', async () => {
  const jid = '254700000098@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'Can you assist me please?' } }
  await orbit.orbitGrowthCommand(sock, jid, message, 'Can you assist me please?', { isGroup: false, prefix: '.' })
  const reply = sock.sent.at(-1).payload.text
  assert.match(reply, /support team on WhatsApp/i)
  assert.doesNotMatch(reply, /\.orbit/)
})

test('unclear gibberish receives clarification instead of a support ticket', async () => {
  const jid = '254700000098@s.whatsapp.net'
  const ownerJid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'hbdbsbdsbbsbs' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].chatId, jid)
  assert.match(sock.sent[0].payload.text, /not quite sure what you mean/i)
  assert.match(sock.sent[0].payload.text, /Where is my order\?|payments|help/i)
  assert.doesNotMatch(sock.sent[0].payload.text, /ticket/i)
})

test('repeated-character noise receives clarification instead of a support ticket', async () => {
  const jid = '254700000099@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'Gggggg' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.' })
  assert.equal(sock.sent.length, 1)
  assert.match(sock.sent[0].payload.text, /not quite sure what you mean/i)
  assert.doesNotMatch(sock.sent[0].payload.text, /support ticket|OG-SUPPORT/i)
})

test('customer thanks receive a welcome response instead of a support ticket', async () => {
  const jid = '254700000098@s.whatsapp.net'
  const ownerJid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'Thanks for your help!' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].chatId, jid)
  assert.match(sock.sent[0].payload.text, /You’re welcome/i)
  assert.doesNotMatch(sock.sent[0].payload.text, /ticket/i)
  assert.doesNotMatch(sock.sent[0].payload.text, /support follow-up/i)
})

test('customer first greetings and acknowledgements receive natural guidance', async () => {
  const jid = '254700000098@s.whatsapp.net'
  const ownerJid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'Sawa' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].chatId, jid)
  assert.match(sock.sent[0].payload.text, /Got it/i)
  assert.match(sock.sent[0].payload.text, /order ID/i)
  assert.doesNotMatch(sock.sent[0].payload.text, /ticket|support follow-up/i)
})

test('complex and unclassified customer questions are forwarded for support follow-up', async () => {
  const jid = '254700000097@s.whatsapp.net'
  const ownerJid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'Why was I charged twice and why is my order still not working?' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  assert.equal(sock.sent.length, 2)
  assert.equal(sock.sent[0].chatId, ownerJid)
  assert.match(sock.sent[0].payload.text, /Support follow-up/)
  assert.match(sock.sent[0].payload.text, /charged twice/i)
  assert.equal(sock.sent[1].chatId, jid)
  assert.match(sock.sent[1].payload.text, /created a support ticket/i)
  assert.match(sock.sent[1].payload.text, /charged twice/i)
})

test('support follow-ups from one customer reuse one ticket and show the channel footer once', async () => {
  const jid = '254700000096@s.whatsapp.net'
  const ownerJid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const first = { key: { remoteJid: jid }, message: { conversation: 'Why is my payment missing?' } }
  const second = { key: { remoteJid: jid }, message: { conversation: 'I was charged twice and the order is still not working.' } }
  await orbit.orbitGrowthCommand(sock, jid, first, first.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  await orbit.orbitGrowthCommand(sock, jid, second, second.message.conversation, { isGroup: false, prefix: '.', ownerChatId: ownerJid })
  const ownerMessages = sock.sent.filter(item => item.chatId === ownerJid).map(item => item.payload.text)
  const customerMessages = sock.sent.filter(item => item.chatId === jid).map(item => item.payload.text)
  assert.equal(ownerMessages.length, 2)
  assert.match(ownerMessages[0], /Message: \*#1\*/)
  assert.match(ownerMessages[1], /Message: \*#2\*/)
  const firstTicket = ownerMessages[0].match(/Ticket: \*([^*]+)\*/)[1]
  assert.match(firstTicket, /OG-SUPPORT-/)
  assert.equal(firstTicket, ownerMessages[1].match(/Ticket: \*([^*]+)\*/)[1])
  assert.match(customerMessages[0], /Thanks for contacting \*Orbit Growth Support\*/)
  assert.match(customerMessages[0], /Join our WhatsApp channel/)
  assert.doesNotMatch(customerMessages[1], /Thanks for contacting \*Orbit Growth Support\*/)
  assert.doesNotMatch(customerMessages[1], /Join our WhatsApp channel/)
  assert.match(customerMessages[1], /existing support ticket/i)
})

test('repeated natural replies become concise instead of repeating the same response', async () => {
  const jid = '254700000099@s.whatsapp.net'
  const message = { key: { remoteJid: jid }, message: { conversation: 'Hello' } }
  const sock = fakeSocket()
  await orbit.orbitGrowthCommand(sock, jid, message, 'Hello', { isGroup: false, prefix: '.' })
  await orbit.orbitGrowthCommand(sock, jid, message, 'Hi! What can we help you with today?', { isGroup: false, prefix: '.' })
  assert.equal(sock.sent.length, 2)
  assert.notEqual(sock.sent[0].payload.text, sock.sent[1].payload.text)
  assert.match(sock.sent[1].payload.text, /still help/i)
})

test('customer replies show bounded typing presence first and suppress identical spam', async () => {
  const jid = '254700000095@s.whatsapp.net'
  const sent = []
  const presence = []
  const sock = {
    sent,
    async sendPresenceUpdate(state, chatId) { presence.push({ state, chatId }) },
    async sendMessage(chatId, payload, options) {
      sent.push({ chatId, payload, options })
      return { key: { id: String(sent.length) } }
    }
  }
  const message = { key: { remoteJid: jid }, message: { conversation: 'order' } }
  await orbit.orbitGrowthCommand(sock, jid, message, 'order', { isGroup: false, prefix: '.' })
  await orbit.orbitGrowthCommand(sock, jid, message, 'order', { isGroup: false, prefix: '.' })
  assert.deepEqual(presence.map(item => item.state), ['composing', 'paused'])
  assert.equal(sent.length, 1)
  assert.match(sent[0].payload.text, /order ID/i)
})

test('customer response retries after WhatsApp rejects the previous send', async () => {
  const jid = '254700000094@s.whatsapp.net'
  let attempts = 0
  const sock = {
    sent: [],
    async sendMessage(chatId, payload, options) {
      attempts += 1
      if (attempts <= 2) throw new Error('temporary WhatsApp send failure')
      this.sent.push({ chatId, payload, options })
      return { key: { id: String(this.sent.length) } }
    }
  }
  const message = { key: { remoteJid: jid }, message: { conversation: 'What services do you offer?' } }
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.' })
  await orbit.orbitGrowthCommand(sock, jid, message, message.message.conversation, { isGroup: false, prefix: '.' })
  assert.equal(attempts, 3)
  assert.equal(sock.sent.length, 1)
  assert.match(sock.sent[0].payload.text, /social-media growth services/i)
})

test('owner Orbit Growth replies are immediate without customer typing or deduplication', async () => {
  const jid = '254700000001@s.whatsapp.net'
  const sent = []
  const presence = []
  const sock = {
    sent,
    async sendPresenceUpdate(state, chatId) { presence.push({ state, chatId }) },
    async sendMessage(chatId, payload, options) {
      sent.push({ chatId, payload, options })
      return { key: { id: String(sent.length) } }
    }
  }
  const message = { key: { remoteJid: jid }, message: { conversation: 'order' } }
  const previousKey = process.env.ORBIT_GROWTH_API_KEY
  const previousFetch = global.fetch
  process.env.ORBIT_GROWTH_API_KEY = 'owner-fast-test-key'
  global.fetch = async () => fakeResponse({ order: { orderId: 'OG-FAST', status: 'Processing' } })
  try {
    const startedAt = Date.now()
    await orbit.orbitGrowthCommand(sock, jid, message, 'order OG-FAST', { isGroup: false, prefix: '.', isOwnerOrSudoCheck: true })
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 300, `owner response took ${elapsed}ms`)
    assert.deepEqual(presence, [])
    assert.equal(sent.length, 2)
    assert.match(sent[0].payload.text, /checking order/i)
    assert.match(sent[1].payload.text, /ORDER UPDATE/)
  } finally {
    if (previousKey === undefined) delete process.env.ORBIT_GROWTH_API_KEY
    else process.env.ORBIT_GROWTH_API_KEY = previousKey
    global.fetch = previousFetch
  }
})

test('order formatting includes Nairobi order and completion times with a readable status', () => {
  const text = orbit.formatOrder({ order: {
    orderId: 'OG-77',
    status: 'completed_successfully',
    createdAt: '2026-11-28T12:00:00Z',
    completedAt: '2026-11-28T15:30:00Z'
  } })
  assert.match(text, /Status: \*Completed Successfully\*/)
  assert.match(text, /Ordered: 28 Nov 2026, 15:00 GMT\+3/)
  assert.match(text, /Completed: 28 Nov 2026, 18:30 GMT\+3/)
})

test('customer is prompted for an order ID and can switch to all orders with checkout email', async () => {
  const jid = '254700000001@s.whatsapp.net'
  const sock = fakeSocket()
  const message = { key: { remoteJid: jid }, message: { conversation: 'track my order' } }
  const originalFetch = global.fetch
  const originalApiKey = process.env.ORBIT_GROWTH_API_KEY
  process.env.ORBIT_GROWTH_API_KEY = 'unit-test-key'
  let request
  global.fetch = async (url, options) => {
    request = { url, options }
    return fakeResponse({ orders: [{ orderId: 'OG-1', status: 'Processing' }] })
  }
  try {
    await orbit.orbitGrowthCommand(sock, jid, message, 'track my order', { isGroup: false, prefix: '!' })
    assert.match(sock.sent.at(-1).payload.text, /reply with your Orbit Growth order ID/i)
    assert.deepEqual(orbit.parsePendingCustomerInput(jid, 'OG-991'), { action: 'order', rest: 'OG-991' })
    assert.deepEqual(orbit.parsePendingCustomerInput(jid, '24'), { action: 'order', rest: '24' })
    assert.deepEqual(orbit.parsePendingCustomerInput(jid, 'all'), { action: 'orders', rest: '' })

    await orbit.orbitGrowthCommand(sock, jid, message, 'order all', { isGroup: false, prefix: '!' })
    assert.match(sock.sent.at(-1).payload.text, /email address you used at checkout/i)
    assert.deepEqual(orbit.parsePendingCustomerInput(jid, 'lee@example.com'), { action: 'orders', rest: 'lee@example.com' })
    await orbit.orbitGrowthCommand(sock, jid, message, 'orders lee@example.com', { isGroup: false, prefix: '!' })
    assert.deepEqual(JSON.parse(request.options.body), { customerEmail: 'lee@example.com' })
    assert.match(sock.sent.at(-1).payload.text, /ORDER SUMMARY/)
  } finally {
    global.fetch = originalFetch
    if (originalApiKey === undefined) delete process.env.ORBIT_GROWTH_API_KEY
    else process.env.ORBIT_GROWTH_API_KEY = originalApiKey
    orbit.clearPendingCustomerLookup(jid)
  }
})

test('common Orbit Growth FAQ questions receive accurate automatic answers', async () => {
  const sock = fakeSocket()
  const jid = '254700000001@s.whatsapp.net'
  const message = { key: { remoteJid: jid }, message: { conversation: 'How long will delivery take?' } }
  await orbit.orbitGrowthCommand(sock, jid, message, '.orbit faq order_status', { isGroup: false, prefix: '.' })
  assert.match(sock.sent.at(-1).payload.text, /reply with your order ID/i)
  assert.match(sock.sent.at(-1).payload.text, /WhatsApp channel/i)

  await orbit.orbitGrowthCommand(sock, jid, message, '.orbit faq payment', { isGroup: false, prefix: '.' })
  assert.match(sock.sent.at(-1).payload.text, /M-Pesa and card top-ups/i)
  assert.match(sock.sent.at(-1).payload.text, /payment-provider confirmation/i)

  await orbit.orbitGrowthCommand(sock, jid, message, '.orbit faq security', { isGroup: false, prefix: '.' })
  assert.match(sock.sent.at(-1).payload.text, /Never share your social-media password/i)
})

test('customer price questions use the live service catalog without inventing prices', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key', ORBIT_GROWTH_API_URL: 'https://orbitgrowth.leetec.online' }, async () => {
    const originalFetch = global.fetch
    let request
    global.fetch = async (url, options) => {
      request = { url, options }
      return fakeResponse({ services: [
        { id: 'ig-followers', name: 'Instagram Followers', platform: 'Instagram', rate: '150', currency: 'KES', min: 100, max: 10000 },
        { id: 'yt-views', name: 'YouTube Views', rate: '300', currency: 'KES' }
      ] })
    }
    try {
      const sock = fakeSocket()
      const question = 'What is the price for Instagram followers?'
      const message = { key: { remoteJid: '254700000003@s.whatsapp.net' }, message: { conversation: question } }
      assert.deepEqual(orbit.parseCustomerQuestion(question), { topic: 'pricing' })
      await orbit.orbitGrowthCommand(sock, message.key.remoteJid, message, question, { isGroup: false, prefix: '.' })
      assert.equal(request.url, 'https://orbitgrowth.leetec.online/api/integrations/whatsapp/v1/services')
      assert.equal(request.options.headers['x-orbit-growth-api-key'], 'unit-test-key')
      const text = sock.sent.at(-1).payload.text
      assert.match(text, /CURRENT ORBIT GROWTH SERVICE PRICES/)
      assert.match(text, /Instagram Followers/)
      assert.match(text, /KES 150/)
      assert.doesNotMatch(text, /YouTube Views/)
      assert.doesNotMatch(text, /support ticket/i)
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('price questions fall back to the catalog link when live pricing is unavailable', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: undefined }, async () => {
    const sock = fakeSocket()
    const question = 'How much are Instagram likes?'
    const message = { key: { remoteJid: '254700000004@s.whatsapp.net' }, message: { conversation: question } }
    await orbit.orbitGrowthCommand(sock, message.key.remoteJid, message, question, { isGroup: false, prefix: '.' })
    const text = sock.sent.at(-1).payload.text
    assert.match(text, /Rates and availability can change/i)
    assert.match(text, /https:\/\/orbitgrowth\.co\.ke\//)
    assert.doesNotMatch(text, /support ticket/i)
  })
})

test('TikTok likes and YouTube views price questions stay query-specific', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key', ORBIT_GROWTH_API_URL: 'https://orbitgrowth.leetec.online' }, async () => {
    const originalFetch = global.fetch
    global.fetch = async () => fakeResponse({ services: [
      { name: 'TikTok Likes', platform: 'TikTok', rate: '220', currency: 'KES', min: 100, max: 50000 },
      { name: 'YouTube Views', platform: 'YouTube', rate: '310', currency: 'KES', min: 1000, max: 1000000 },
      { name: 'Instagram Followers', platform: 'Instagram', rate: '150', currency: 'KES' }
    ] })
    try {
      const jid = '254700000005@s.whatsapp.net'
      const message = { key: { remoteJid: jid }, message: { conversation: '' } }
      const sock = fakeSocket()

      for (const [question, expected, excluded] of [
        ['What is the price for TikTok likes?', [/TikTok Likes/, /KES 220/, /100–50000/], /YouTube Views/],
        ['How much are YouTube views?', [/YouTube Views/, /KES 310/, /1000–1000000/], /TikTok Likes/]
      ]) {
        message.message.conversation = question
        await orbit.orbitGrowthCommand(sock, jid, message, question, { isGroup: false, prefix: '.' })
        const text = sock.sent.at(-1).payload.text
        for (const pattern of expected) assert.match(text, pattern)
        assert.doesNotMatch(text, excluded)
        assert.doesNotMatch(text, /support ticket|I can still help\. Reply with an order ID/i)
      }
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('customer can privately look up an order by ID and receives a concise, privacy-conscious response', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key', ORBIT_GROWTH_API_URL: 'https://orbitgrowth.leetec.online' }, async () => {
    const originalFetch = global.fetch
    let request
    global.fetch = async (url, options) => {
      request = { url, options }
      return fakeResponse({ order: { orderId: 'OG-12345', status: 'Shipped', createdAt: '2026-11-28T12:00:00Z', items: [{ name: 'Wireless keyboard', quantity: 1, lineTotal: '4500' }], paymentStatus: 'Paid', fulfillmentStatus: 'Dispatched', total: '4500', currency: 'KES', customerEmail: 'private@example.com', shippingAddress: 'Private street', trackingUrl: 'https://track.example/1' } })
    }
    try {
      const sock = fakeSocket()
      const message = { key: { remoteJid: '254700000001@s.whatsapp.net' }, message: { conversation: 'order OG-12345' } }
      await orbit.orbitGrowthCommand(sock, message.key.remoteJid, message, 'order OG-12345', { isGroup: false, prefix: '!' })
      assert.equal(request.url, 'https://orbitgrowth.leetec.online/api/integrations/whatsapp/v1/orders/lookup')
      assert.equal(request.options.method, 'POST')
      assert.equal(request.options.headers['x-orbit-growth-api-key'], 'unit-test-key')
      assert.deepEqual(JSON.parse(request.options.body), { orderId: 'OG-12345' })
      assert.match(sock.sent[0].payload.text, /checking order/i)
      const text = sock.sent.at(-1).payload.text
      assert.doesNotMatch(text, /Thanks for contacting \*Orbit Growth Support\*/)
      assert.doesNotMatch(text, /Join our WhatsApp channel/)
      assert.match(text, /ORDER UPDATE/)
      assert.match(text, /#OG-12345/)
      assert.match(text, /Shipped/)
      assert.match(text, /Wireless keyboard × 1/)
      assert.match(text, /Payment: \*Paid\*/)
      assert.match(text, /Delivery: \*Dispatched\*/)
      assert.match(text, /KES 4500/)
      assert.match(text, /https:\/\/track\.example\/1/)
      assert.doesNotMatch(text, /private@example\.com/)
      assert.doesNotMatch(text, /Private street/)
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('natural customer order phrases all reach the private lookup flow', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key' }, async () => {
    const originalFetch = global.fetch
    const jid = '254700000001@s.whatsapp.net'
    const requests = []
    global.fetch = async (url, options) => {
      requests.push({ url, options })
      return fakeResponse({ order: { orderId: '24', status: 'Processing' } })
    }
    try {
      for (const phrase of ['24', 'my order 24', 'order 24', 'order #24', 'order number 24', 'check my order 24', 'where is my order 24']) {
        const sock = fakeSocket()
        const message = { key: { remoteJid: jid }, message: { conversation: phrase } }
        await orbit.orbitGrowthCommand(sock, jid, message, phrase, { isGroup: false, prefix: '!' })
        assert.match(sock.sent.at(-1).payload.text, /ORDER UPDATE/)
      }
      assert.equal(requests.length, 7)
      for (const request of requests) assert.deepEqual(JSON.parse(request.options.body), { orderId: '24' })

      const promptSocket = fakeSocket()
      const promptMessage = { key: { remoteJid: jid }, message: { conversation: 'order' } }
      await orbit.orbitGrowthCommand(promptSocket, jid, promptMessage, 'order', { isGroup: false, prefix: '!' })
      assert.match(promptSocket.sent.at(-1).payload.text, /reply with your Orbit Growth order ID/i)
      assert.equal(requests.length, 7)
    } finally {
      global.fetch = originalFetch
      orbit.clearPendingCustomerLookup(jid)
    }
  })
})

test('order lookup is refused in groups without calling Orbit Growth', async () => {
  const originalFetch = global.fetch
  let called = false
  global.fetch = async () => { called = true; return fakeResponse({}) }
  try {
    const sock = fakeSocket()
    const message = { key: { remoteJid: '123@g.us' }, message: { conversation: '.orbit order OG-1' } }
    await orbit.orbitGrowthCommand(sock, '123@g.us', message, '.orbit order OG-1', { isGroup: true, prefix: '.' })
    assert.equal(called, false)
    assert.match(sock.sent[0].payload.text, /private chat only/i)
  } finally {
    global.fetch = originalFetch
  }
})

test('customer can continue a pending lookup by replying with a bare order ID or checkout email', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key' }, async () => {
    const originalFetch = global.fetch
    const requests = []
    global.fetch = async (url, options) => {
      requests.push(JSON.parse(options.body))
      return fakeResponse({ order: { orderId: 'OG-991', status: 'Processing' } })
    }
    const jid = '254700000001@s.whatsapp.net'
    const message = { key: { remoteJid: jid }, message: { conversation: 'track my order' } }
    try {
      const prompt = fakeSocket()
      await orbit.orbitGrowthCommand(prompt, jid, message, 'track my order', { isGroup: false, prefix: '!' })
      const byId = fakeSocket()
      await orbit.orbitGrowthCommand(byId, jid, message, 'OG-991', { isGroup: false, prefix: '!' })
      assert.deepEqual(requests[0], { orderId: 'OG-991' })
      assert.match(byId.sent.at(-1).payload.text, /ORDER UPDATE/)

      const allPrompt = fakeSocket()
      await orbit.orbitGrowthCommand(allPrompt, jid, message, 'all orders', { isGroup: false, prefix: '!' })
      const byEmail = fakeSocket()
      await orbit.orbitGrowthCommand(byEmail, jid, message, 'lee@example.com', { isGroup: false, prefix: '!' })
      assert.deepEqual(requests[1], { customerEmail: 'lee@example.com' })
      assert.match(byEmail.sent.at(-1).payload.text, /ORDER UPDATE/)
    } finally {
      global.fetch = originalFetch
      orbit.clearPendingCustomerLookup(jid)
    }
  })
})

test('support reply is owner/sudo only and posts ticketId plus the full message', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key' }, async () => {
    const originalFetch = global.fetch
    let request
    global.fetch = async (url, options) => {
      request = { url, options }
      return fakeResponse({ success: true, ticket: { id: 'T-204' } })
    }
    try {
      const sock = fakeSocket()
      const message = { key: { remoteJid: '254700000001@s.whatsapp.net' }, message: { conversation: '.orbit reply T-204 | We are checking this for you.' } }
      await orbit.orbitGrowthCommand(sock, message.key.remoteJid, message, '.orbit reply T-204 | We are checking this for you.', { isGroup: false, isOwnerOrSudoCheck: true, prefix: '.' })
      assert.equal(request.url, 'https://orbitgrowth.leetec.online/api/integrations/whatsapp/v1/support/reply')
      assert.deepEqual(JSON.parse(request.options.body), { ticketId: 'T-204', message: 'We are checking this for you.' })
      assert.match(sock.sent[0].payload.text, /Sending your support reply/i)
      assert.match(sock.sent[0].payload.text, /T-204/)
      assert.match(sock.sent.at(-1).payload.text, /Reply sent/)
      assert.match(sock.sent.at(-1).payload.text, /T-204/)

      const deniedSocket = fakeSocket()
      await orbit.orbitGrowthCommand(deniedSocket, message.key.remoteJid, message, '.orbit reply T-204 | Unauthorized', { isGroup: false, isOwnerOrSudoCheck: false, prefix: '.' })
      assert.match(deniedSocket.sent[0].payload.text, /Only the bot owner or sudo/i)
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('unconfigured API key fails safely without making a network request', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: undefined }, async () => {
    const originalFetch = global.fetch
    let called = false
    global.fetch = async () => { called = true; return fakeResponse({}) }
    try {
      const sock = fakeSocket()
      const message = { key: { remoteJid: '254700000001@s.whatsapp.net' }, message: { conversation: '.orbit order OG-1' } }
      await orbit.orbitGrowthCommand(sock, message.key.remoteJid, message, '.orbit order OG-1', { isGroup: false, prefix: '.' })
      assert.equal(called, false)
      assert.match(sock.sent[0].payload.text, /not configured/i)
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('customer can privately look up all orders by their checkout email', async () => {
  await withEnvironment({ ORBIT_GROWTH_API_KEY: 'unit-test-key' }, async () => {
    const originalFetch = global.fetch
    let request
    global.fetch = async (url, options) => {
      request = { url, options }
      return fakeResponse({ orders: [
        { orderId: 'OG-1', status: 'Processing', customerEmail: 'lee@example.com' },
        { orderId: 'OG-2', status: 'Shipped', customerEmail: 'lee@example.com' }
      ] })
    }
    try {
      const sock = fakeSocket()
      const jid = '254700000001@s.whatsapp.net'
      const message = { key: { remoteJid: jid }, message: { conversation: 'orders lee@example.com' } }
      await orbit.orbitGrowthCommand(sock, jid, message, 'orders lee@example.com', { isGroup: false, prefix: '!' })
      assert.deepEqual(JSON.parse(request.options.body), { customerEmail: 'lee@example.com' })
      assert.match(sock.sent.at(-1).payload.text, /2 orders/)
      assert.match(sock.sent.at(-1).payload.text, /#OG-1/)
      assert.match(sock.sent.at(-1).payload.text, /#OG-2/)
      assert.doesNotMatch(sock.sent.at(-1).payload.text, /lee@example.com/)
    } finally {
      global.fetch = originalFetch
    }
  })
})

test('unfiltered all-orders request asks for an email and makes no API call', async () => {
  const originalFetch = global.fetch
  let called = false
  global.fetch = async () => { called = true; return fakeResponse({ orders: [] }) }
  try {
    const sock = fakeSocket()
    const jid = '254700000001@s.whatsapp.net'
    const message = { key: { remoteJid: jid }, message: { conversation: 'order all' } }
    await orbit.orbitGrowthCommand(sock, jid, message, 'order all', { isGroup: false, prefix: '!' })
    assert.equal(called, false)
    assert.match(sock.sent[0].payload.text, /reply with the email address you used at checkout/i)
  } finally {
    global.fetch = originalFetch
  }
})
