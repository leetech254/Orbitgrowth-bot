'use strict'

const { CHANNEL_LINKS } = require('../lib/channelAutomation')
const { orbitGrowthSettings, DEFAULT_GREETING_RESPONSES, GREETING_CATEGORIES, normalizeGreetingCategory } = require('../lib/orbitGrowthSettings')
const DEFAULT_API_URL = 'https://orbitgrowth.leetec.online'
const ORDERS_LOOKUP_PATH = '/api/integrations/whatsapp/v1/orders/lookup'
const SUPPORT_REPLY_PATH = '/api/integrations/whatsapp/v1/support/reply'
const SERVICES_CATALOG_PATH = process.env.ORBIT_GROWTH_SERVICES_PATH || '/api/integrations/whatsapp/v1/services'
const REQUEST_TIMEOUT_MS = 15000
const MAX_REPLY_LENGTH = 2000
const PENDING_LOOKUP_TTL_MS = 10 * 60 * 1000
const REPLY_DEDUP_TTL_MS = 5 * 60 * 1000
const CUSTOMER_DUPLICATE_TTL_MS = 30 * 1000
const CUSTOMER_SUPPORT_TICKET_TTL_MS = 24 * 60 * 60 * 1000
const TYPING_BASE_MS = 450
const TYPING_PER_CHAR_MS = 6
const TYPING_MIN_MS = 500
const TYPING_MAX_MS = 5000
const pendingCustomerLookups = new Map()
const recentCustomerReplies = new Map()
const recentCustomerSends = new WeakMap()
const customerIntroShown = new WeakMap()
const recentCustomerEscalations = new Map()
const customerSupportTickets = new Map()
const orderLookupQueue = []
let activeOrderLookups = 0

function orderLookupLimit() {
  const configured = Number(process.env.ORBIT_GROWTH_MAX_CONCURRENT_LOOKUPS || 2)
  return Number.isInteger(configured) && configured > 0 && configured <= 10 ? configured : 2
}

function drainOrderLookupQueue() {
  while (activeOrderLookups < orderLookupLimit() && orderLookupQueue.length) {
    const next = orderLookupQueue.shift()
    activeOrderLookups += 1
    Promise.resolve().then(next.task).then(next.resolve, next.reject).finally(() => {
      activeOrderLookups -= 1
      drainOrderLookupQueue()
    })
  }
}

function lookupOrders(body) {
  return new Promise((resolve, reject) => {
    orderLookupQueue.push({ task: () => postJson(ORDERS_LOOKUP_PATH, body), resolve, reject })
    drainOrderLookupQueue()
  })
}

function configuredPrefix(context = {}) {
  const value = Object.prototype.hasOwnProperty.call(context, 'prefix')
    ? String(context.prefix ?? '')
    : (typeof global.prefix === 'string' ? global.prefix : '.')
  return value.toLowerCase() === 'none' ? '' : value
}

function commandName(context = {}) {
  return `${configuredPrefix(context)}orbit`
}

function normalizeOrderIdentifier(value) {
  return String(value || '')
    .trim()
    .replace(/^(?:id|number|no\.?)\s*/i, '')
    .replace(/^(?:is|:|-|#)\s*/i, '')
    .replace(/\s+(?:(?:is|was|has been|has|have been|were)\s+)?(?:not\s+delivered|not\s+received|delivered|received|cancelled|canceled|failed|completed|fulfilled|filled|processing|pending)(?:\b.*)?$/i, '')
    .replace(/\s+(?:status|details?)$/i, '')
    .trim()
    .replace(/^#/, '')
    .trim()
}

function parsePrefixlessRequest(userMessage) {
  const raw = String(userMessage || '').trim()
  const order = raw.match(/^(?:(?:orbit(?:\s+growth)?|orbitgrowth)\s+)?(?:(?:(?:please|can you|could you|i want to|i need to)\s+)?(?:check|track|lookup|look\s+up|find|show|tell me|what(?:'s|\s+is)|where(?:'s|\s+is)|status\s+of)\s+)?(?:(?:my|the)\s+)?(all\s+)?(?:(?:my|the)\s+)?(orders?)(?:\s+(?:status|details?))?(?:\s+([\s\S]+))?$/i)
  if (order) {
    const rest = normalizeOrderIdentifier((order[3] || '').trim().replace(/^(?:(?:for|by)\s+)?(?:(?:customer\s+)?email\s+)?/i, ''))
    const hasAllKeyword = /^all(?:\s+|$)/i.test(rest)
    const isAllOrders = Boolean(order[1]) || order[2].toLowerCase() === 'orders' || hasAllKeyword
    const identifier = hasAllKeyword ? rest.replace(/^all\s*/i, '').trim() : rest
    return { action: isAllOrders ? 'orders' : 'order', rest: identifier }
  }
  const reply = raw.match(/^(?:(?:orbit(?:\s+growth)?|orbitgrowth)\s+)?(?:support\s+)?reply\s+(\S+)\s*\|\s*([\s\S]+)$/i)
  if (reply) return { action: 'reply', rest: `${reply[1]} | ${reply[2].trim()}` }
  return null
}

function parsePrefixlessControl(userMessage, context = {}) {
  let raw = String(userMessage || '').trim()
  const prefix = configuredPrefix(context)
  if (prefix && raw.toLowerCase().startsWith(prefix.toLowerCase())) raw = raw.slice(prefix.length).trimStart()
  const match = raw.match(/^(?:orbit\s+growth|orbitgrowth)\s+(on|off|status)$/i)
  return match ? { action: match[1].toLowerCase() } : null
}

function parseCommand(userMessage, context = {}) {
  const prefix = configuredPrefix(context)
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const raw = String(userMessage || '').trim()
  const control = parsePrefixlessControl(raw, context)
  if (control) return control
  if (/^(?:help|start|menu)$/i.test(raw)) return { action: raw.toLowerCase(), rest: '' }
  if (/^(?:all|all\s+orders?|orders)$/i.test(raw)) return { action: 'orders', rest: '' }
  if (new RegExp(`^(?:${escapedPrefix}\\s*)?orbit\\s+(help|start|menu)$`, 'i').test(raw)) {
    return { action: raw.match(/(help|start|menu)$/i)[1].toLowerCase(), rest: '' }
  }
  const explicitOrbit = prefix && new RegExp(`^${escapedPrefix}\\s*orbit(?=\\s|$)`, 'i').test(raw)
  if (explicitOrbit) {
    const remainder = raw.replace(new RegExp(`^${escapedPrefix}\\s*orbit(?=\\s|$)`, 'i'), '').trimStart()
    const commandMatch = remainder.match(/^(\S+)(?:\s+([\s\S]*))?$/)
    return { action: (commandMatch?.[1] || 'help').toLowerCase(), rest: commandMatch?.[2] || '' }
  }
  const prefixless = parsePrefixlessRequest(raw)
  if (prefixless) return prefixless
  // A customer commonly pastes the ID by itself after seeing it in an
  // order confirmation. Require a digit or separator so ordinary words do
  // not become accidental order lookups.
  if (/^#?(?=[a-z0-9_-]{2,}$)(?=.*(?:\d|[-_]))[a-z0-9][a-z0-9_-]*$/i.test(raw)) {
    return { action: 'order', rest: raw.replace(/^#/, '') }
  }
  const question = parseCustomerQuestion(raw)
  if (question) {
    if (question.topic === 'order_status' && question.orderId) return { action: 'order', rest: question.orderId }
    if (question.topic === 'support_followup') return { action: 'escalate', rest: question.question }
    return { action: 'faq', rest: question.topic, detail: question }
  }
  const remainder = raw.replace(new RegExp(`^(?:${escapedPrefix}\\s*)?orbit(?=\\s|$)`, 'i'), '').trimStart()
  const match = remainder.match(/^(\S+)(?:\s+([\s\S]*))?$/)
  return { action: (match?.[1] || 'help').toLowerCase(), rest: match?.[2] || '' }
}

function endpoint(path) {
  const base = String(process.env.ORBIT_GROWTH_API_URL || DEFAULT_API_URL).trim().replace(/\/+$/, '')
  const url = new URL(base)
  if (url.protocol !== 'https:') throw new Error('Orbit Growth API URL must use HTTPS.')
  return `${url.origin}${path}`
}

async function postJson(path, body) {
  const apiKey = String(process.env.ORBIT_GROWTH_API_KEY || '').trim()
  if (!apiKey) throw new Error('NOT_CONFIGURED')
  const response = await fetch(endpoint(path), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-orbit-growth-api-key': apiKey
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  let data = null
  try { data = await response.json() } catch (_) {}
  return { response, data }
}

async function fetchServiceCatalog() {
  const apiKey = String(process.env.ORBIT_GROWTH_API_KEY || '').trim()
  if (!apiKey) throw new Error('NOT_CONFIGURED')
  const response = await fetch(endpoint(SERVICES_CATALOG_PATH), {
    headers: { accept: 'application/json', 'x-orbit-growth-api-key': apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  let data = null
  try { data = await response.json() } catch (_) {}
  if (!response.ok) throw Object.assign(new Error(`SERVICE_CATALOG_${response.status}`), { status: response.status })
  return data
}

function serviceCatalogItems(data) {
  const candidate = data?.services || data?.data?.services || data?.data?.results || data?.results || data?.data || data
  return Array.isArray(candidate) ? candidate.filter(item => item && typeof item === 'object') : []
}

function serviceValue(service, names) {
  return pick(service, names) || pick(service?.pricing, names) || pick(service?.price, names)
}

function liveServicePriceText(question, data) {
  const items = serviceCatalogItems(data)
  if (!items.length) return null
  const query = String(question || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ')
  const ignored = /^(?:what|are|the|price|prices|cost|rate|rates|for|of|how|much|can|you|tell|me|please|service|services|do|your|is|and|on|to)$/i
  const terms = query.split(/\s+/).filter(term => term.length >= 3 && !ignored.test(term))
  const ranked = items.map(service => {
    const haystack = JSON.stringify(service).toLowerCase()
    const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0)
    return { service, score }
  }).filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score).slice(0, 8)
  const lines = []
  for (const { service } of ranked) {
    const name = serviceValue(service, ['name', 'title', 'serviceName', 'service_name', 'description'])
    const price = serviceValue(service, ['rate', 'price', 'cost', 'amount', 'unitPrice', 'unit_price'])
    if (!name || price === null || price === undefined || price === '') continue
    const currency = serviceValue(service, ['currency', 'currencyCode', 'currency_code']) || 'KES'
    const min = serviceValue(service, ['min', 'minimum', 'minQuantity', 'min_quantity'])
    const max = serviceValue(service, ['max', 'maximum', 'maxQuantity', 'max_quantity'])
    const platform = serviceValue(service, ['platform', 'network', 'category'])
    const range = min || max ? ` (${min || '?'}–${max || '?'} units)` : ''
    lines.push(`• *${shorten(name, 90)}*${platform ? ` — ${shorten(platform, 30)}` : ''}: *${shorten(currency, 8)} ${shorten(price, 40)}${range}*`)
  }
  if (!lines.length) return null
  return `📋 *CURRENT ORBIT GROWTH SERVICE PRICES*\n\n${lines.join('\n')}\n\nPrices and availability can change. Confirm the final total, delivery estimate, and limits in the service catalogue before ordering: https://orbitgrowth.co.ke/`
}

async function liveServicePricing(question) {
  try {
    return liveServicePriceText(question, await fetchServiceCatalog())
  } catch (error) {
    if (!['NOT_CONFIGURED', 'SERVICE_CATALOG_404'].includes(error.message)) console.warn('[orbit-growth] Live service price lookup unavailable:', error.message || error)
    return null
  }
}

function pick(object, names) {
  for (const name of names) {
    const value = object?.[name]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return null
}

function shorten(value, max = 180) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function displayDateTime(value) {
  if (!value) return null
  const timestamp = typeof value === 'number' && Math.abs(value) < 1e12 ? value * 1000 : value
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return shorten(value, 48)
  const dateOnly = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
  const options = { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' }
  if (!dateOnly) Object.assign(options, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
  return new Intl.DateTimeFormat('en-GB', options).format(date)
}

function formatStatus(value) {
  return shorten(value, 80).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
}

function unwrapOrder(data) {
  if (!data || data.found === false || data.success === false || data.data?.found === false || data.data?.success === false) return null
  let candidate = data.order || data.data?.order || data.data || data.result?.order || data.result || data
  if (Array.isArray(candidate)) candidate = candidate[0]
  if (Array.isArray(candidate?.orders)) candidate = candidate.orders[0]
  return candidate && typeof candidate === 'object' && Object.keys(candidate).length ? candidate : null
}

function unwrapOrders(data) {
  if (!data || data.found === false || data.success === false || data.data?.found === false || data.data?.success === false) return []
  const collection = Array.isArray(data) ? data : data.orders || data.data?.orders || data.result?.orders || data.data?.results || (Array.isArray(data.data) ? data.data : null)
  if (Array.isArray(collection)) return collection.filter((order) => order && typeof order === 'object')
  const order = unwrapOrder(data)
  return order ? [order] : []
}

function formatItems(items, currency) {
  if (!Array.isArray(items) || !items.length) return []
  return items.slice(0, 8).map((item) => {
    const name = shorten(pick(item, ['name', 'title', 'productName', 'product_name', 'sku']) || 'Item', 90)
    const quantity = pick(item, ['quantity', 'qty', 'count'])
    const amount = pick(item, ['lineTotal', 'line_total', 'totalPrice', 'total_price', 'amount'])
    const price = amount === null ? '' : ` — ${currency ? `${shorten(currency, 12)} ` : ''}${shorten(amount, 48)}`
    return `• ${name}${quantity ? ` × ${shorten(quantity, 12)}` : ''}${price}`
  })
}

function formatOrder(data) {
  const order = unwrapOrder(data)
  if (!order) return '📦 No matching order was found. Check the order ID and try again.'
  const orderId = pick(order, ['orderId', 'order_id', 'number', 'orderNumber', 'id'])
  const status = formatStatus(pick(order, ['status', 'orderStatus', 'order_status']) || '')
  const placed = displayDateTime(pick(order, ['createdAt', 'created_at', 'placedAt', 'orderedAt', 'ordered_at', 'orderDate', 'order_date', 'date']))
  const completed = displayDateTime(pick(order, ['completedAt', 'completed_at', 'completionTime', 'completion_time', 'completionDate', 'completion_date', 'completedDate', 'completed_date', 'finishedAt', 'finished_at', 'fulfilledAt', 'fulfilled_at', 'deliveredAt', 'delivered_at']) || pick(order.completion, ['completedAt', 'completed_at', 'at']) || pick(order.fulfillment, ['completedAt', 'completed_at', 'fulfilledAt', 'fulfilled_at', 'deliveredAt', 'delivered_at']))
  const lastUpdated = displayDateTime(pick(order, ['updatedAt', 'updated_at', 'lastUpdatedAt', 'last_updated_at']))
  const total = pick(order, ['total', 'totalAmount', 'total_amount', 'amount'])
  const currency = pick(order, ['currency', 'currencyCode', 'currency_code'])
  const tracking = pick(order, ['trackingUrl', 'tracking_url', 'trackingLink', 'tracking_link'])
  const payment = pick(order, ['paymentStatus', 'payment_status']) || pick(order.payment, ['status', 'state'])
  const delivery = pick(order, ['fulfillmentStatus', 'fulfillment_status', 'shippingStatus', 'shipping_status', 'deliveryStatus', 'delivery_status']) || pick(order.fulfillment, ['status']) || pick(order.delivery, ['status'])
  const items = formatItems(pick(order, ['items', 'lineItems', 'line_items', 'products']), currency)
  const lines = ['📦 *ORDER UPDATE*']
  if (orderId) lines.push(`Order ID: *#${shorten(orderId, 80)}*`)
  if (status) lines.push(`Status: *${shorten(status, 80)}*`)
  if (placed || completed || lastUpdated || items.length || payment || delivery) lines.push('', '*Order details*')
  if (placed) lines.push(`Ordered: ${placed}`)
  if (completed) lines.push(`Completed: ${completed}`)
  else if (lastUpdated) lines.push(`Last updated: ${lastUpdated}`)
  if (items.length) lines.push('Items:', ...items)
  if (Array.isArray(pick(order, ['items', 'lineItems', 'line_items', 'products'])) && pick(order, ['items', 'lineItems', 'line_items', 'products']).length > items.length) {
    lines.push(`• Plus ${pick(order, ['items', 'lineItems', 'line_items', 'products']).length - items.length} more item(s)`)
  }
  if (payment) lines.push(`Payment: *${shorten(payment, 80)}*`)
  if (delivery) lines.push(`Delivery: *${shorten(delivery, 80)}*`)
  if (total !== null) {
    const amount = typeof total === 'object' ? pick(total, ['amount', 'value']) : total
    const code = currency || (typeof total === 'object' ? pick(total, ['currency', 'currencyCode']) : null)
    if (amount !== null) lines.push('', `Total: *${code ? `${shorten(code, 12)} ` : ''}${shorten(amount, 48)}*`)
  }
  if (tracking) lines.push(`Tracking: ${shorten(tracking, 250)}`)
  return lines.join('\n')
}

function formatOrders(data) {
  const orders = unwrapOrders(data)
  if (!orders.length) return '📦 No matching orders were found. Check the customer email and try again.'
  const shown = orders.slice(0, 5).map((order) => formatOrder({ order }))
  const lines = [`📦 *ORDER SUMMARY* — ${orders.length} order${orders.length === 1 ? '' : 's'}`, '', ...shown.flatMap((text, index) => index ? ['', text] : [text])]
  if (orders.length > shown.length) lines.push('', `Plus ${orders.length - shown.length} more order(s).`)
  return lines.join('\n')
}

function serviceError(status) {
  if (status === 401 || status === 403) return '❌ Orbit Growth rejected the API key. Ask the bot administrator to check its configuration.'
  if (status === 404) return '📦 No matching order or support ticket was found.'
  if (status === 429) return '⏳ Orbit Growth is receiving too many requests. Please wait a moment and try again.'
  return '❌ Orbit Growth could not complete that request right now. Please try again later.'
}

function normalizeLookupResult(data) {
  if (!data || data.found === false || data.success === false || data.order === null) return null
  return formatOrder(data)
}

function parseCustomerQuestion(value) {
  const rawText = String(value || '').trim().replace(/\s+/g, ' ')
  const text = rawText.replace(/[?!.]+$/g, '')
  if (!text) return rawText ? { topic: 'unclear' } : null
  const orderId = text.match(/\b(?:order\s*(?:id|number|no\.?)[\s:#-]*)([a-z0-9][a-z0-9_-]{2,})\b/i)?.[1]
    || text.match(/\b(?:where is my order|my order is|status of my order)\s+#?([a-z0-9][a-z0-9_-]{2,})$/i)?.[1]
    || text.match(/\border\s+#?(?!status\b|is\b|was\b|has\b|been\b|not\b|delivered\b|received\b|failed\b|cancelled?\b|completed?\b|fulfilled?\b|filled\b)([a-z0-9][a-z0-9_-]{2,})\b/i)?.[1]
    || null
  if (/^(?:hello|helo|hi+|hallo|holla|hie+|hey+|hiya|heyyo|yo+|yoh|oyaa|oya|sup|wassup|what(?:'s| is) up|howdy|good morning|good afternoon|good evening|good day|morning|mornin|afternoon|evening|habari|mambo|mambo vipi|sasa|sasa hivi|niaje|uko aje|vipi|jambo|salama|salam|salaam|asalamualaikum|sawubona|sanibonani|how far|big up|sharp sharp|eish|hey there|yo there|help|faq|start)[!,.\s]*$/i.test(text) || /^(?:hello|helo|hi+|hey+)[!,.\s]+(?:what can (?:you|we) help (?:me|you) with(?: today)?|what can you do|how can you help)\??$/i.test(text)) return { topic: 'welcome' }
  if (/^(?:what can you do|what do you do|how can you help)\??$/i.test(text) || /\b(?:what can you do|what do you do|how can you help|show|list|all|available)\b.*\b(?:features?|options?|services?|capabilities?|help|customer|support)\b|\b(?:features?|capabilities?|customer options?|available services?)\b/i.test(text)) return { topic: 'features' }
  if (/^(?:menu|customer menu|support menu)$/i.test(text)) return { topic: 'features' }
  if (/\b(?:cancel|cancellation|change my order|edit my order)\b/i.test(text) && !/\b(?:failed|failure|problem|issue|not working|unable|cannot|can't)\b/i.test(text)) return { topic: 'cancellation', orderId }
  if (/\b(?:how do i|how can i|where can i|i want to|can i)\b.*\b(?:order|buy|purchase|start|get started)\b|\b(?:place|make|create|start)\b.*\b(?:order|purchase)\b/i.test(text) && !/\b(?:cancel|cancellation|change|edit)\b/i.test(text)) return { topic: 'ordering' }
  if (/\b(?:price|prices|cost|rate|rates|charge|charges|how much)\b/i.test(text)) return { topic: 'pricing' }
  if (/\b(?:service|services|social media|social media marketing|social growth|smm|boost(?:ing)?|followers?|likes?|views?|engagement|instagram|facebook|tiktok|youtube|twitter|x account)\b/i.test(text) && !/\b(?:problem|issue|not working|wrong|missing|charged|failed|failure)\b/i.test(text)) return { topic: 'services' }
  if (/\b(?:sign ?up|register|registration|log ?in|login|account|dashboard|profile|username|forgot password|reset password)\b/i.test(text) && !/\b(?:problem|issue|not working|cannot|can't|unable|failed|failure)\b/i.test(text)) return { topic: 'account' }
  if (/\b(?:wallet balance|wallet credit|credit balance|wallet\s+(?:top ?up|deposit)|top ?up\s+(?:my\s+)?wallet)\b/i.test(text) && !/\b(?:problem|issue|not working|wrong|missing|charged|failed|failure|reversed|refund)\b/i.test(text)) return { topic: 'wallet' }
  if (/^(?:thanks?|thank\s+(?:you|u)|thx|thnx|ty|tysm|many thanks|big thanks|thanks a million|much appreciated|much obliged|appreciated|(?:i\s+)?appreciate(?: it| your help)|i(?:['’]m| am) grateful|grateful|i owe you one|you(?:['’]ve| have) been helpful|you(?:['’]re| are) (?:a lifesaver|the best)|that(?:'s| is) helpful|that helps|cheers|asante(?: sana)?|ahsante(?: sana)?|shukran|nashukuru|asante kabisa|nashukuru sana|(?:ok(?:ay)?|alright|perfect|great|awesome|excellent)\s*,?\s*thanks?)(?:\s*(?:,|!|-)?\s*(?:so much|a lot|a bunch|heaps|very much|for your help|for the help|for checking|for explaining|for sorting that out|again|kindly))?[!.]*$/i.test(text)) return { topic: 'thanks' }
  if (/^(?:ok(?:ay)?|alright|all right|aright|got it|understood|noted|sure|yes|yep|yeah|fine|sounds good|that's fine|no problem|no worries|sawa|sawa sawa|sawa basi|poa|poa sana|fiti|safi|nimeelewa|nimekupata|nimeget|wagwan|wagwam|wagwan bro|wagwan fam|what(?:['’]s| is) good|what's up|how(?:'s| is) it going)[!.?,\s]*$/i.test(text)) return { topic: 'acknowledgement' }
  if (/\b(?:password|passcode|one[- ]time code|otp|recovery code)\b/i.test(text)) return { topic: 'security' }
  if (/\b(?:order\s*(?:id|number|no\.?))\b/i.test(text) && /\b(?:find|where|locate|check|what)\b/i.test(text)) return { topic: 'find_order_id' }
  if (text.length > 90 || /\b(?:why|problem|issue|not working|wrong|missing|charged|complaint|urgent|cannot|can't|unable|dispute|scam|fraud)\b/i.test(text) || /\bpayment\b.*\b(?:failed|failure)\b/i.test(text) || /\b(?:wallet|top[ -]?up|m-?pesa|mpesa|paystack|refund|cancel(?:lation)?)\b.*\b(?:failed|failure|reversed|missing|not received|charged)\b/i.test(text)) {
    return { topic: 'support_followup', question: text }
  }
  if (/\b(?:deliver(?:y|ed)|not delivered|not received|haven't received|shipping|tracking|track|parcel|package|order status|order update|order completed|completion|complete|fulfilled|fulfil?led|filled|cancelled|canceled|failed|failure|where is my order|my order is|how long)\b/i.test(text)) return { topic: 'order_status', orderId }
  if (/\b(?:payment|pay|paid|top[ -]?up|m[ -]?pesa|paystack|wallet|deposit|balance)\b/i.test(text)) return { topic: 'payment' }
  if (/\b(?:refund|refunds|return|returns)\b/i.test(text)) return { topic: 'refund' }
  if (/\b(?:cancel|cancellation|change my order|edit my order)\b/i.test(text)) return { topic: 'cancellation', orderId }
  if (/\b(?:support|human|agent|contact|talk to someone|help|assist|assistance)\b/i.test(text)) return { topic: 'support' }
  if (/\b(?:what is orbit growth|what does orbit growth|about orbit growth|what services|lee(?:[\s-]+tech)?|orbit(?:[\s-]+growth)?|smm)\b/i.test(text)) return { topic: 'about' }
  const compact = text.replace(/[^a-z]/gi, '')
  const vowels = (compact.match(/[aeiou]/gi) || []).length
  if (/^[!?.,~_\-…]+$/.test(text) || /^[a-z]{1,3}$/i.test(text) || /^(?:([a-z])\1{3,})$/i.test(compact) || /^(?=.*[a-z])(?=.*[A-Z])[a-z]{8,}$/i.test(text)) return { topic: 'unclear' }
  if (!/[\s@]/.test(text) && compact.length >= 8 && vowels / compact.length < 0.2) return { topic: 'unclear' }
  return null
}

function setPendingCustomerLookup(chatId, type) {
  pendingCustomerLookups.set(String(chatId), { type, expiresAt: Date.now() + PENDING_LOOKUP_TTL_MS })
}

function clearPendingCustomerLookup(chatId) {
  pendingCustomerLookups.delete(String(chatId))
}

function parsePendingCustomerInput(chatId, value) {
  const key = String(chatId || '')
  const pending = pendingCustomerLookups.get(key)
  if (!pending) return null
  if (pending.expiresAt <= Date.now()) {
    pendingCustomerLookups.delete(key)
    return null
  }
  const text = String(value || '').trim()
  if (!text) return null
  if (/^(?:all|all\s+orders?|orders)$/i.test(text)) return { action: 'orders', rest: '' }
  const email = text.match(/^(?:all\s+orders?\s+)?([^\s@]+@[^\s@]+\.[^\s@]+)$/i)?.[1]
  if (email && pending.type === 'email') return { action: 'orders', rest: email }
  const orderId = text.match(/^(?:(?:my\s+)?order\s*(?:(?:id|number|no\.?)\s*[:#-]?\s*)?|#)?([a-z0-9][a-z0-9_-]{1,})$/i)?.[1]
  if (orderId && ['orderId', 'email'].includes(pending.type) && /[\d-]/.test(orderId)) return { action: 'order', rest: orderId }
  return null
}

function faqResponse(topic, detail = '') {
  switch (topic) {
    case 'features':
      return {
        text: 'Here are the Orbit Growth customer features available in this chat:\n\n• *Order lookup* — send `order <order ID>` or ask “where is my order?”\n• *All orders* — send `all` or `all orders`; I will ask for the checkout email\n• *Delivery and tracking* — ask about delivery time, shipping, tracking, or order status\n• *Payments and wallet* — ask about M-Pesa, card top-ups, wallet credit, or payment status\n• *Refunds and cancellation* — ask about refunds, returns, cancellation, or changing an order\n• *Pricing and services* — ask about rates, costs, limits, or available services\n• *Account security* — ask what information is safe to share\n• *Support follow-up* — send a detailed question or problem and Orbit Growth Support will review it\n\nCustomer conversations are prefixless. Send your question or order ID whenever you are ready.',
        pendingType: null
      }
    case 'welcome':
      return {
        text: 'I can help check an order or explain common account questions.\n\n• One order: send `order <order ID>` or simply send “track my order”.\n• All orders: send `all` or `order all`; I will ask for the checkout email.\n• You can also ask about payment, delivery, refunds, cancellation, pricing, or account security.',
        pendingType: 'orderId'
      }
    case 'thanks':
      return {
        text: 'You’re welcome. I’m glad I could help. If you need anything else, send your question or order ID here anytime.',
        pendingType: null
      }
    case 'acknowledgement':
      return {
        text: 'Got it. I’m here if you need anything else—send your question or order ID whenever you’re ready.',
        pendingType: null
      }
    case 'order_status':
      {
        const wording = String(detail || '').toLowerCase()
        let text = 'I can check the latest order status and provider update. Please reply with your order ID so I can verify the current result privately.'
        if (/not delivered|not received|haven.?t received/.test(wording)) text = 'I can verify whether the order is still processing, dispatched, delivered, or delayed. Please reply with your order ID. If the provider marks it delivered but you have not received it, Orbit Growth Support will review the delivery issue.'
        else if (/cancelled|canceled/.test(wording)) text = 'I can verify whether the order was cancelled by the provider, rejected, or is still being processed. Please reply with your order ID so I can check the latest status and next step.'
        else if (/failed|failure/.test(wording)) text = 'I can check whether the order failed, was rejected, or has a recoverable provider error. Please reply with your order ID so the latest result can be verified privately.'
        else if (/fulfilled|fulfil?led|filled|completed|delivered/.test(wording)) text = 'I can verify whether the order was completed, fulfilled, or delivered and show the latest provider update. Please reply with your order ID.'
      return {
        text: `${text} To check all orders instead, reply \`all\`; I will then ask for the email used at checkout.`,
        pendingType: 'orderId'
      }
      }
    case 'find_order_id':
      return {
        text: 'Your order ID is shown in the order confirmation and in *My Orders* in your Orbit Growth account. Reply with the exact ID to check it, or reply `all` to list orders using your checkout email.',
        pendingType: 'orderId'
      }
    case 'services':
      return {
        text: 'Orbit Growth provides social-media growth services such as followers, likes, views, and engagement where currently available. Open the live service catalogue to compare platforms, rates, delivery estimates, limits, and requirements before ordering: https://orbitgrowth.co.ke/\n\nNever share a social-media password or one-time code. Send an order ID here if you need help with an existing order.',
        pendingType: null
      }
    case 'ordering':
      return {
        text: 'To place an order, sign in to your Orbit Growth account, choose a currently available service, enter the public target link and quantity, review the delivery estimate and total, then confirm payment. Keep the order ID from the confirmation so I can check it here later: https://orbitgrowth.co.ke/\n\nDo not send passwords, recovery codes, or card details in WhatsApp.',
        pendingType: null
      }
    case 'account':
      return {
        text: 'You can register, sign in, and manage orders or wallet activity from the Orbit Growth website: https://orbitgrowth.co.ke/\n\nFor a login or account problem, tell Orbit Growth Support what step failed without sending your password or one-time code. For an order-specific check, send the order ID.',
        pendingType: null
      }
    case 'wallet':
      return {
        text: 'Wallet and payment options are shown in your Orbit Growth account. After a confirmed M-Pesa or card payment, wallet credit may take a short time to appear; check your wallet history and keep the payment reference. Never send card details, passwords, or one-time codes here. For an order check, send the order ID.',
        pendingType: null
      }
    case 'payment':
      return {
        text: 'Orbit Growth supports M-Pesa and card top-ups. Wallet credit is applied after payment-provider confirmation, and some top-ups may need review. Check your wallet history for the latest result. For an order-specific check, send `order <order ID>`. Never send card details, passwords, or one-time codes here.',
        pendingType: null
      }
    case 'security':
      return {
        text: 'Never share your social-media password, account password, recovery code, one-time code, or card details in WhatsApp. Orbit Growth only needs the public target link requested by the service. For an order check, send `order <order ID>`.',
        pendingType: null
      }
    case 'refund':
      return {
        text: 'Refund or wallet-credit eligibility depends on verified provider results and the order terms. Eligible credits are posted to the Orbit Growth wallet; they are not automatically returned to the original payment method. Please review the Terms of Service: https://orbitgrowth.co.ke/terms or contact support with your order ID.',
        pendingType: 'orderId'
      }
    case 'cancellation':
      return {
        text: 'Cancellation is possible only when the selected provider and the order status allow it. A request is not confirmed until your order page or Orbit Growth Support confirms it. Please reply with your order ID so you can check the current status, then contact support if you need a cancellation review.',
        pendingType: 'orderId'
      }
    case 'pricing':
      return {
        text: 'Rates and availability can change. Review the service description, limits, and full total in KES before confirming an order in your Orbit Growth account: https://orbitgrowth.co.ke/',
        pendingType: null
      }
    case 'support':
      return {
        text: 'For account help, create a private support ticket from your Orbit Growth account or contact the support team on WhatsApp: https://wa.me/254116553618. For a quick order check here, reply with your order ID.',
        pendingType: 'orderId'
      }
    case 'about':
      return {
        text: 'Lee Tech / Orbit Growth provides SMM and social-growth services through the Orbit Growth platform. You can compare currently available services and manage orders and wallet activity from one account. Services, rates, delivery timing, and results can vary; review the current listing before ordering: https://orbitgrowth.co.ke/',
        pendingType: null
      }
    case 'unclear':
      return {
        text: 'I’m not quite sure what you mean yet, but I’m happy to help. You can send your order ID, ask “Where is my order?”, or ask about payments, delivery, refunds, or services. Type `help` to see more options.',
        pendingType: null
      }
    default:
      return { text: 'I can help with an order ID, all orders by checkout email, payment, delivery, refunds, cancellation, pricing, or account security. Send `help` to see options.', pendingType: null }
  }
}

function greetingResponses(settings) {
  const configured = typeof settings?.getGreetingResponses === 'function' ? settings.getGreetingResponses() : {}
  return GREETING_CATEGORIES.reduce((responses, category) => {
    responses[category] = String(configured?.[category] || DEFAULT_GREETING_RESPONSES[category])
    return responses
  }, {})
}

function greetingSettingsText(settings, command) {
  const responses = greetingResponses(settings)
  return [
    '👋 *CUSTOMER GREETING RESPONSES*',
    '',
    `• *welcome* — ${responses.welcome}`,
    `• *thanks* — ${responses.thanks}`,
    `• *acknowledgement* — ${responses.acknowledgement}`,
    '',
    '*Owner commands*',
    `• ${command} greeting set welcome | Your welcome message`,
    `• ${command} greeting set thanks | Your thank-you message`,
    `• ${command} greeting set acknowledgement | Your acknowledgement message`,
    `• ${command} greeting reset <category|all>`
  ].join('\n')
}

function handleGreetingSettings(settings, rest, command) {
  const value = String(rest || '').trim()
  if (!value || /^(?:status|list|show)$/i.test(value)) return greetingSettingsText(settings, command)
  const setMatch = value.match(/^(?:set|configure)\s+(\S+)\s*\|\s*([\s\S]+)$/i)
  if (setMatch) {
    const category = normalizeGreetingCategory(setMatch[1])
    if (!category) return `❌ Unsupported greeting category. Use: ${GREETING_CATEGORIES.join(', ')}.`
    try {
      settings.setGreetingResponse(category, setMatch[2])
      return `✅ The *${category}* customer response was saved.\n\n${greetingSettingsText(settings, command)}`
    } catch (error) {
      return `❌ Could not save that greeting response: ${error.message || error}`
    }
  }
  const resetMatch = value.match(/^reset(?:\s+(\S+))?$/i)
  if (resetMatch) {
    const category = resetMatch[1] && resetMatch[1].toLowerCase() !== 'all' ? resetMatch[1] : undefined
    try {
      settings.resetGreetingResponses(category)
      return `✅ Greeting response${category ? ` for *${normalizeGreetingCategory(category) || category}*` : 's'} reset to default.\n\n${greetingSettingsText(settings, command)}`
    } catch (error) {
      return `❌ Could not reset that greeting response: ${error.message || error}`
    }
  }
  return `Usage: ${command} greeting [status|set <welcome|thanks|acknowledgement> | message|reset <category|all>]`
}

async function send(sock, chatId, message, text) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await sock.sendMessage(chatId, { text }, { quoted: message })
    } catch (error) {
      if (attempt < 2) {
        await wait(750)
        continue
      }
      console.warn('[orbit-growth] WhatsApp send failed', { chatId, error: error?.message || String(error) })
    }
  }
  return null
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function customerTextKey(chatId, text) {
  return `${String(chatId)}:${String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()}`
}

async function sendCustomerMessage(sock, chatId, message, text, dedupeText = text) {
  const key = customerTextKey(chatId, dedupeText)
  const now = Date.now()
  const history = recentCustomerSends.get(sock) || new Map()
  recentCustomerSends.set(sock, history)
  const previous = history.get(key)
  for (const [sendKey, timestamp] of history) {
    if (now - timestamp > CUSTOMER_DUPLICATE_TTL_MS) history.delete(sendKey)
  }
  if (previous && now - previous < CUSTOMER_DUPLICATE_TTL_MS) return null

  if (typeof sock?.sendPresenceUpdate === 'function') {
    try {
      await sock.sendPresenceUpdate('composing', chatId)
      const typingMs = Math.min(TYPING_MAX_MS, Math.max(TYPING_MIN_MS, TYPING_BASE_MS + Math.round(String(text || '').length * TYPING_PER_CHAR_MS)))
      await wait(typingMs)
    } catch (_) {}
    try { await sock.sendPresenceUpdate('paused', chatId) } catch (_) {}
  }
  const result = await send(sock, chatId, message, text)
  // Do not suppress a retry when WhatsApp rejected the previous send.
  if (result !== null) history.set(key, now)
  return result
}

function customerSupportMessage(sock, chatId, text) {
  const shown = customerIntroShown.get(sock) || new Set()
  customerIntroShown.set(sock, shown)
  const key = String(chatId)
  if (shown.has(key)) return text
  shown.add(key)
  const lines = ['🙏 Thanks for contacting *Orbit Growth Support*.', '', text]
  const channelUrl = String(CHANNEL_LINKS.find((channel) => /^ORBIT GROWTH\b/i.test(channel.name))?.url || '').trim()
  if (channelUrl) {
    try {
      const parsed = new URL(channelUrl)
      if (parsed.protocol === 'https:' && (parsed.hostname === 'wa.me' || parsed.hostname === 'whatsapp.com' || parsed.hostname.endsWith('.whatsapp.com'))) {
        lines.push('', `📢 Join our WhatsApp channel: ${parsed.toString()}`)
      }
    } catch (_) {}
  }
  return lines.join('\n')
}

async function sendCustomer(sock, chatId, message, text, context = {}) {
  if (context.isOwnerOrSudoCheck === true) return send(sock, chatId, message, text)
  return sendCustomerMessage(sock, chatId, message, customerSupportMessage(sock, chatId, text), text)
}

function supportReference(chatId) {
  const suffix = String(chatId || '').replace(/\D/g, '').slice(-6) || 'guest'
  return `OG-SUPPORT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${suffix}`
}

function customerSupportTicket(chatId) {
  const key = String(chatId)
  const current = customerSupportTickets.get(key)
  if (current && current.expiresAt > Date.now()) return current
  const ticket = { reference: supportReference(chatId), messageCount: 0, lastMessage: '', expiresAt: Date.now() + CUSTOMER_SUPPORT_TICKET_TTL_MS }
  customerSupportTickets.set(key, ticket)
  return ticket
}

async function escalateCustomer(sock, chatId, message, question, context = {}) {
  const ticket = customerSupportTicket(chatId)
  const excerpt = shorten(question, 900)
  const ownerChatId = String(context.ownerChatId || '').trim()
  const escalationKey = customerTextKey(chatId, excerpt)
  const now = Date.now()
  const previousEscalation = recentCustomerEscalations.get(escalationKey)
  for (const [key, timestamp] of recentCustomerEscalations) {
    if (now - timestamp > REPLY_DEDUP_TTL_MS) recentCustomerEscalations.delete(key)
  }
  const isDuplicateEscalation = previousEscalation && now - previousEscalation < REPLY_DEDUP_TTL_MS
  if (!isDuplicateEscalation) recentCustomerEscalations.set(escalationKey, now)
  if (!isDuplicateEscalation) {
    ticket.messageCount += 1
    ticket.lastMessage = excerpt
    ticket.expiresAt = now + CUSTOMER_SUPPORT_TICKET_TTL_MS
  }
  if (!isDuplicateEscalation && ownerChatId && ownerChatId !== String(chatId)) {
    await send(sock, ownerChatId, null, [
      '🆘 *Orbit Growth Support follow-up*',
      `Ticket: *${ticket.reference}*`,
      `Message: *#${ticket.messageCount}*`,
      `Customer: ${String(chatId).replace(/@.*/, '')}`,
      '',
      `New message: ${excerpt}`,
      '',
      'This message was added to the same customer support ticket.'
    ].join('\n'))
  }
  const customerText = ticket.messageCount === 1
    ? [`I’ve created a support ticket for your question. Reference: *${ticket.reference}*`, 'A support team member will review the details and follow up. If this is about an order, please also send the order ID so the team can investigate faster.', '', `Your message: “${excerpt}”`]
    : [`I’ve added this message to your existing support ticket *${ticket.reference}* (message #${ticket.messageCount}).`, 'The support team will review the full conversation together and follow up with you.', '', `Added message: “${excerpt}”`]
  return sendCustomer(sock, chatId, message, customerText.join('\n'), context)
}

function customerReplyText(chatId, topic, text, repeatText) {
  const key = `${String(chatId)}:${topic}`
  const now = Date.now()
  const previous = recentCustomerReplies.get(key)
  for (const [replyKey, timestamp] of recentCustomerReplies) {
    if (now - timestamp > REPLY_DEDUP_TTL_MS) recentCustomerReplies.delete(replyKey)
  }
  return {
    text: previous && now - previous < REPLY_DEDUP_TTL_MS ? repeatText : text,
    commit() { recentCustomerReplies.set(key, now) }
  }
}

async function orbitGrowthCommand(sock, chatId, message, userMessage, context = {}) {
  const command = commandName(context)
  let parsed = parseCommand(userMessage, context)
  // Continue the last private lookup when the customer replies with the
  // requested ID or checkout email instead of repeating a command.
  const pendingInput = parsePendingCustomerInput(chatId, userMessage)
  if (pendingInput) parsed = pendingInput
  const action = parsed.action
  const rest = String(parsed.rest || '').trim()
  const isGroup = context.isGroup === true || String(chatId).endsWith('@g.us')
  const settings = context.settings || orbitGrowthSettings
  const replyCustomer = text => sendCustomer(sock, chatId, message, text, context)

  if (['on', 'off', 'status'].includes(action)) {
    if (!context.isOwnerOrSudoCheck) {
      return send(sock, chatId, message, '❌ Only the bot owner or sudo can change Orbit Growth customer-support settings.')
    }
    const enabled = settings.isEnabled()
    if (action === 'status') {
      return send(sock, chatId, message, `🛍️ *Orbit Growth customer interactions:* ${enabled ? '*ON* ✅' : '*OFF* ⏸️'}\nCustomers can ask FAQs or send “order <order ID>” without a prefix.`)
    }
    const nextEnabled = action === 'on'
    settings.setEnabled(nextEnabled)
    if (!nextEnabled) pendingCustomerLookups.clear()
    return send(sock, chatId, message, `✅ Orbit Growth customer interactions are now *${nextEnabled ? 'ON' : 'OFF'}*.${nextEnabled ? '\nCustomers can ask FAQs or check orders without a prefix.' : '\nCustomer FAQs and order lookups will be paused; owner/sudo support-ticket replies remain available.'}`)
  }

  if (['greeting', 'greetings', 'welcome'].includes(action)) {
    if (!context.isOwnerOrSudoCheck) return send(sock, chatId, message, '❌ Greeting response settings are available to the bot owner or sudo only.')
    return send(sock, chatId, message, handleGreetingSettings(settings, rest, command))
  }

  if (isGroup) {
    return send(sock, chatId, message, '🔒 Orbit Growth order and support tools are available in private chat only. Please message the bot directly.')
  }

  if (action === 'help' || action === 'start') {
    const owner = context.isOwnerOrSudoCheck === true
    const ownerCommand = name => owner ? `${command} ${name}` : name
    return send(sock, chatId, message, [
      '🛍️ *ORBIT GROWTH SUPPORT*',
      '',
      '• Send `order <order ID>` or ask “where is my order?” — I will ask for the ID if needed',
      '• Send `all` or `order all` — I will ask for the checkout email to find all orders',
      `• ${ownerCommand('order <order ID>')} — check your order status`,
      `• ${ownerCommand('orders <checkout email>')} — list your orders`,
      '• Ask about payment, delivery, refunds, cancellation, prices, or account security for an automatic FAQ answer',
      ...(owner ? [`• ${ownerCommand('reply <ticket ID> | <message>')} — send a support reply (owner/sudo only)`, `• ${command} on|off|status — customer support switch`, `• ${command} greeting — view or customize greeting responses`] : []),
      '',
      'Order lookup is private. Use the order ID from your confirmation message.'
    ].join('\n'))
  }

  if (action === 'faq') {
    if (!settings.isEnabled()) return replyCustomer('🕒 Orbit Growth automatic support is temporarily paused. Please try again later or contact support through the Orbit Growth website.')
    const answer = faqResponse(rest.toLowerCase(), parsed.detail?.question || '')
    const category = rest.toLowerCase()
    const originalQuestion = String(parsed.detail?.question || userMessage || '').replace(/\s+/g, ' ').trim()
    if (['welcome', 'thanks', 'acknowledgement'].includes(category)) answer.text = greetingResponses(settings)[category]
    if (category === 'pricing') answer.text = await liveServicePricing(originalQuestion) || answer.text
    if (answer.pendingType) setPendingCustomerLookup(chatId, answer.pendingType)
    const repeatText = answer.pendingType === 'orderId'
      ? 'I can still help with that. Send the order ID when you are ready, or reply `all` to use the checkout email lookup.'
      : category === 'pricing'
        ? 'I can still check current service prices. Ask for a specific service, for example: “What is the price for TikTok likes?”'
      : 'I can still help. Reply with an order ID or ask about delivery, payment, refunds, cancellation, pricing, or security.'
    // Different pricing questions must not suppress one another. Keep the
    // cooldown for the exact same question so accidental WhatsApp retries do
    // not produce duplicate replies.
    const replyTopic = category === 'pricing'
      ? `faq:pricing:${originalQuestion.toLowerCase()}`
      : `faq:${rest.toLowerCase()}`
    const response = customerReplyText(chatId, replyTopic, answer.text, repeatText)
    const result = await replyCustomer(response.text)
    if (result !== null) response.commit()
    return result
  }

  if (action === 'escalate') {
    return escalateCustomer(sock, chatId, message, rest || 'Customer requested Orbit Growth Support assistance.', context)
  }

  if (action === 'order' || action === 'lookup') {
    if (!settings.isEnabled()) return replyCustomer('🕒 Orbit Growth order assistance is temporarily paused. Please try again later or visit our WhatsApp channel for updates.')
    if (!rest) {
      setPendingCustomerLookup(chatId, 'orderId')
      return replyCustomer('Please reply with your Orbit Growth order ID (for example, `OG-12345`). To check all orders instead, reply `all`; I will then ask for the checkout email.')
    }
    if (!String(process.env.ORBIT_GROWTH_API_KEY || '').trim()) return replyCustomer('⚠️ Order lookup is not configured yet. Please contact the bot administrator.')
    clearPendingCustomerLookup(chatId)
    await replyCustomer(`🔎 I’m checking order *#${shorten(rest, 80)}* now. I’ll send the latest status shortly.`)
    try {
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rest)
      const body = isEmail ? { customerEmail: rest } : { orderId: rest }
      const { response, data } = await lookupOrders(body)
      if (!response.ok) return replyCustomer(serviceError(response.status))
      const output = normalizeLookupResult(data)
      return replyCustomer(output || '📦 No matching order was found. Check the order ID and try again.')
    } catch (error) {
      if (error.message === 'NOT_CONFIGURED') return replyCustomer('⚠️ Order lookup is not configured yet. Please contact the bot administrator.')
      if (error.name === 'TimeoutError' || error.name === 'AbortError') return replyCustomer('⏳ The order lookup timed out. Please try again shortly.')
      console.error('[orbit-growth] Order lookup failed:', error.message || error)
      return replyCustomer('❌ Order lookup is temporarily unavailable. Please try again later.')
    }
  }

  if (action === 'orders') {
    if (!settings.isEnabled()) return replyCustomer('🕒 Orbit Growth order assistance is temporarily paused. Please try again later or visit our WhatsApp channel for updates.')
    if (!rest) {
      setPendingCustomerLookup(chatId, 'email')
      return replyCustomer('Please reply with the email address you used at checkout so I can look up all your orders. For one order, reply with its order ID instead.')
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rest)) {
      setPendingCustomerLookup(chatId, 'email')
      return replyCustomer('Please reply with a valid checkout email address to list all orders. You can send one order ID instead.')
    }
    if (!String(process.env.ORBIT_GROWTH_API_KEY || '').trim()) return replyCustomer('⚠️ Order lookup is not configured yet. Please contact the bot administrator.')
    clearPendingCustomerLookup(chatId)
    await replyCustomer('🔎 I’m checking your orders now. I’ll send the latest status shortly.')
    try {
      const { response, data } = await lookupOrders({ customerEmail: rest })
      if (!response.ok) return replyCustomer(serviceError(response.status))
      return replyCustomer(formatOrders(data))
    } catch (error) {
      if (error.message === 'NOT_CONFIGURED') return replyCustomer('⚠️ Order lookup is not configured yet. Please contact the bot administrator.')
      if (error.name === 'TimeoutError' || error.name === 'AbortError') return replyCustomer('⏳ The order lookup timed out. Please try again shortly.')
      console.error('[orbit-growth] Order list lookup failed:', error.message || error)
      return replyCustomer('❌ Order lookup is temporarily unavailable. Please try again later.')
    }
  }

  if (action === 'reply') {
    if (!context.isOwnerOrSudoCheck) return send(sock, chatId, message, '❌ Only the bot owner or sudo can send replies to Orbit Growth support tickets.')
    const separator = rest.indexOf('|')
    const ticketId = (separator < 0 ? rest.split(/\s+/, 1)[0] : rest.slice(0, separator)).trim()
    const replyText = separator < 0 ? '' : rest.slice(separator + 1).replace(/^\s/, '').trim()
    if (!ticketId || !replyText) return send(sock, chatId, message, `Usage: ${command} reply <ticket ID> | <message>\nExample: ${command} reply T-204 | We are checking this for you.`)
    if (replyText.length > MAX_REPLY_LENGTH) return send(sock, chatId, message, `❌ Support replies must not exceed ${MAX_REPLY_LENGTH} characters.`)
    await send(sock, chatId, message, `⏳ Sending your support reply for ticket *${ticketId}* now...`)
    try {
      const { response, data } = await postJson(SUPPORT_REPLY_PATH, { ticketId, message: replyText })
      if (!response.ok) return send(sock, chatId, message, serviceError(response.status))
      if (data?.success === false) return send(sock, chatId, message, '❌ Orbit Growth could not send that reply. Check the ticket ID and try again.')
      const returnedTicketId = pick(data?.ticket, ['ticketId', 'id']) || pick(data?.data?.ticket, ['ticketId', 'id']) || ticketId
      return send(sock, chatId, message, `✅ Reply sent\nTicket: *#${shorten(returnedTicketId, 80)}*`)
    } catch (error) {
      if (error.message === 'NOT_CONFIGURED') return send(sock, chatId, message, '⚠️ Orbit Growth support replies are not configured yet. Please contact the bot administrator.')
      if (error.name === 'TimeoutError' || error.name === 'AbortError') return send(sock, chatId, message, '⏳ Sending the support reply timed out. Check the ticket before retrying to avoid a duplicate.')
      console.error('[orbit-growth] Support reply failed:', error.message || error)
      return send(sock, chatId, message, '❌ Orbit Growth could not send the reply right now. Please try again later.')
    }
  }

  if (context.isOwnerOrSudoCheck === true) return send(sock, chatId, message, `I didn’t recognize that Orbit Growth command. Send ${command} for help.`)
  return escalateCustomer(sock, chatId, message, userMessage, context)
}

module.exports = {
  DEFAULT_API_URL,
  ORDERS_LOOKUP_PATH,
  SUPPORT_REPLY_PATH,
  SERVICES_CATALOG_PATH,
  parsePrefixlessRequest,
  parsePrefixlessControl,
  parseCustomerQuestion,
  parsePendingCustomerInput,
  clearPendingCustomerLookup,
  parseCommand,
  formatOrder,
  orbitGrowthCommand
}
