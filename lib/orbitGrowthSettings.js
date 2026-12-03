'use strict'

const path = require('path')
const { DATA_DIR, readJson, atomicWriteJson } = require('./runtime')

const SETTINGS_PATH = path.join(DATA_DIR, 'orbitGrowthSettings.json')
const GREETING_CATEGORIES = ['welcome', 'thanks', 'acknowledgement']
const DEFAULT_GREETING_RESPONSES = Object.freeze({
  welcome: 'I can help check an order or explain common account questions.\n\n• One order: send `order <order ID>` or simply send “track my order”.\n• All orders: send `all` or `order all`; I will ask for the checkout email.\n• You can also ask about payment, delivery, refunds, cancellation, pricing, or account security.',
  thanks: 'You’re welcome. I’m glad I could help. If you need anything else, send your question or order ID here anytime.',
  acknowledgement: 'Got it. I’m here if you need anything else—send your question or order ID whenever you’re ready.'
})

function normalizeGreetingCategory(value) {
  const category = String(value || '').trim().toLowerCase()
  if (category === 'greeting' || category === 'greetings' || category === 'first' || category === 'first-message') return 'welcome'
  if (category === 'thank' || category === 'thank-you' || category === 'appreciation') return 'thanks'
  if (category === 'ack' || category === 'acknowledgment' || category === 'acknowledgement') return 'acknowledgement'
  return GREETING_CATEGORIES.includes(category) ? category : null
}

function greetingResponsesFrom(state) {
  return GREETING_CATEGORIES.reduce((responses, category) => {
    const custom = typeof state?.greetingResponses?.[category] === 'string' ? state.greetingResponses[category].trim() : ''
    responses[category] = custom || DEFAULT_GREETING_RESPONSES[category]
    return responses
  }, {})
}

function createOrbitGrowthSettings({ filePath = SETTINGS_PATH, defaultEnabled = true } = {}) {
  function readState() {
    const state = readJson(filePath, null)
    return {
      enabled: typeof state?.enabled === 'boolean' ? state.enabled : Boolean(defaultEnabled),
      greetingResponses: greetingResponsesFrom(state)
    }
  }

  function writeState(patch) {
    const current = readJson(filePath, null) || {}
    atomicWriteJson(filePath, { ...current, ...patch })
  }

  function isEnabled() {
    return readState().enabled
  }

  function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('Orbit Growth enabled state must be a boolean.')
    writeState({ enabled })
    return enabled
  }

  function getGreetingResponses() {
    return readState().greetingResponses
  }

  function setGreetingResponse(category, text) {
    const normalized = normalizeGreetingCategory(category)
    const response = String(text || '').trim()
    if (!normalized) throw new TypeError(`Unsupported greeting category. Use: ${GREETING_CATEGORIES.join(', ')}.`)
    if (!response) throw new TypeError('Greeting response cannot be empty.')
    if (response.length > 1000) throw new TypeError('Greeting response must not exceed 1000 characters.')
    const state = readJson(filePath, null) || {}
    writeState({ greetingResponses: { ...(state.greetingResponses || {}), [normalized]: response } })
    return response
  }

  function resetGreetingResponses(category) {
    const normalized = category ? normalizeGreetingCategory(category) : null
    if (category && !normalized) throw new TypeError(`Unsupported greeting category. Use: ${GREETING_CATEGORIES.join(', ')}.`)
    const state = readJson(filePath, null) || {}
    if (!normalized) {
      writeState({ greetingResponses: {} })
      return getGreetingResponses()
    }
    const greetingResponses = { ...(state.greetingResponses || {}) }
    delete greetingResponses[normalized]
    writeState({ greetingResponses })
    return getGreetingResponses()
  }

  return { filePath, readState, isEnabled, setEnabled, getGreetingResponses, setGreetingResponse, resetGreetingResponses }
}

const orbitGrowthSettings = createOrbitGrowthSettings()

module.exports = { SETTINGS_PATH, GREETING_CATEGORIES, DEFAULT_GREETING_RESPONSES, normalizeGreetingCategory, createOrbitGrowthSettings, orbitGrowthSettings }
