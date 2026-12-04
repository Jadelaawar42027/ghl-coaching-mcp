import 'dotenv/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { emailBodyToText } from './email-text.js';

const BASE_URL = 'https://services.leadconnectorhq.com';
const API_VERSION = '2021-07-28';

const TOKEN = process.env.GHL_API_TOKEN;
const LOCATION_ID = process.env.GHL_LOCATION_ID;
const COMPANY_ID = process.env.GHL_COMPANY_ID;

if (!TOKEN || !LOCATION_ID) {
  throw new Error('Missing GHL_API_TOKEN or GHL_LOCATION_ID in .env');
}

const OUTCOME_FIELD_ID = 'aDklmSDnzDVvU8Dpy9yg';

// Lead Priority custom field - same field previously called "Lead
// Temperature" (field ID unchanged), now repurposed with 6 status values:
// Buy Now / Active / Nurture / Low Priority / On Hold / Closed.
const PRIORITY_FIELD_ID = process.env.GHL_LEAD_TEMPERATURE_FIELD_ID || null;

// Hot Lead flag - a SEPARATE field from priority. Orthogonal: a lead can be
// "Active" AND "Hot" at the same time. Auto-applied by the AI when it
// detects strong buying-signal language (see systemPrompt.js), not just on
// explicit broker request.
const HOT_FLAG_FIELD_ID = process.env.GHL_HOT_LEAD_FIELD_ID || null;

// Display labels: GHL stores plain text values (no emoji, cleaner for
// filtering/reporting); the emoji is applied here for anything shown to a
// person. Keep this map as the single source of truth for labels so the
// digest and chat always render identically.
export const PRIORITY_LABELS = {
  'Buy Now': '🔴 Buy Now',
  'Active': '🟠 Active',
  'Nurture': '🟡 Nurture',
  'Low Priority': '⚪ Low Priority',
  'On Hold': '⚫ On Hold',
  'Closed': '🚫 Closed',
};

// Note: no separate "Last Checked" field. Last-broker-contact date is
// derived from real conversation data (most recent OUTBOUND message) rather
// than a manually-maintained field - more accurate, and no extra step for
// brokers to remember. See getLastOutboundMessageDate below.

function extractCustomField(contact, fieldId) {
  if (!fieldId) return null;
  const field = (contact.customFields || []).find((f) => f.id === fieldId);
  return field ? field.value : null;
}

function extractHotFlag(contact) {
  if (!HOT_FLAG_FIELD_ID) return false;
  const raw = extractCustomField(contact, HOT_FLAG_FIELD_ID);
  // Checkbox fields in GHL typically come back as an array of selected
  // option labels (e.g. ["Hot"]) when checked, or empty/absent when not.
  if (Array.isArray(raw)) return raw.length > 0;
  return !!raw;
}

function headers() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    Version: API_VERSION,
    Accept: 'application/json',
  };
}

// --- Request timing / rate-limit logging ---------------------------------------------------
// Every GHL call goes through timedFetch so a slow day can be diagnosed from the logs: is GHL
// answering slowly, returning errors, or rate-limiting us (429 + x-ratelimit-* headers)?
// Individual requests are only logged when slow or failed, to keep the logs readable;
// getBrokerLeadsOverview also logs one summary line per call (see requestStats below).
const SLOW_REQUEST_MS = Number(process.env.GHL_SLOW_REQUEST_MS) || 3000;
const requestStats = new AsyncLocalStorage();

function rateLimitInfo(res) {
  const h = (name) => res.headers.get(name);
  const parts = [
    h('x-ratelimit-remaining') != null && `burst ${h('x-ratelimit-remaining')}/${h('x-ratelimit-max') ?? '?'}`,
    h('x-ratelimit-daily-remaining') != null && `daily ${h('x-ratelimit-daily-remaining')}/${h('x-ratelimit-limit-daily') ?? '?'}`,
    h('retry-after') != null && `retry-after ${h('retry-after')}`,
  ].filter(Boolean);
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

// GHL allows 100 requests per 10 seconds per location. When it answers 429, wait and try again
// (Retry-After if GHL sends one, otherwise 2s, 4s, 8s, 16s, plus up to 1s of jitter so callers
// that were refused together don't all come back at the same moment). If it still refuses, the
// call fails with RateLimitedError, which says so plainly: a rate limit is never reported as
// "access denied".
const RATE_LIMIT_RETRIES = () => Number(process.env.GHL_RATE_LIMIT_RETRIES ?? 4);
const RATE_LIMIT_BASE_MS = () => Number(process.env.GHL_RATE_LIMIT_BASE_MS ?? 2000);
const RATE_LIMIT_MAX_MS = 16000;

export class RateLimitedError extends Error {
  constructor(method, path, tries) {
    super(
      `Rate-limited: GHL refused ${method} ${path} for sending too many requests (429, ${tries} tries). ` +
        'This is a temporary limit, not a permissions problem, and nothing was read. Try again shortly.'
    );
    this.name = 'RateLimitedError';
  }
}

/** How long to wait before retry number `attempt` (0-based) after a 429. */
export function retryDelayMs(attempt, retryAfter, random = Math.random) {
  const seconds = Number(retryAfter);
  const base = Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, RATE_LIMIT_MAX_MS)
    : Math.min(RATE_LIMIT_BASE_MS() * 2 ** attempt, RATE_LIMIT_MAX_MS);
  return base + Math.floor(random() * Math.min(1000, RATE_LIMIT_BASE_MS()));
}

async function fetchOnce(url, init, method, path) {
  const started = Date.now();
  const stats = requestStats.getStore();
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const ms = Date.now() - started;
    console.warn(`GHL ${method} ${path} network error after ${ms}ms: ${err.message}`);
    if (stats) stats.record(ms, 'network-error');
    throw err;
  }
  const ms = Date.now() - started;
  if (stats) stats.record(ms, res.status, res.headers.get('x-ratelimit-remaining'));
  if (!res.ok || ms >= SLOW_REQUEST_MS) {
    console.warn(`GHL ${method} ${path} -> ${res.status} in ${ms}ms${rateLimitInfo(res)}`);
  }
  return res;
}

async function timedFetch(url, init = {}) {
  const method = init.method || 'GET';
  const path = new URL(url).pathname;
  const retries = RATE_LIMIT_RETRIES();
  for (let attempt = 0; ; attempt++) {
    const res = await fetchOnce(url, init, method, path);
    if (res.status !== 429) return res;
    await res.body?.cancel().catch(() => {});
    if (attempt >= retries) {
      console.warn(`GHL ${method} ${path} still rate-limited after ${attempt + 1} tries - giving up.`);
      throw new RateLimitedError(method, path, attempt + 1);
    }
    const wait = retryDelayMs(attempt, res.headers.get('retry-after'));
    console.warn(`GHL ${method} ${path} rate-limited - retry ${attempt + 1}/${retries} in ${wait}ms.`);
    await sleep(wait);
  }
}

function createRequestStats() {
  return {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    slow: 0,
    statuses: {},
    minBurstRemaining: null,
    record(ms, status, burstRemaining) {
      this.count++;
      this.totalMs += ms;
      this.maxMs = Math.max(this.maxMs, ms);
      if (ms >= SLOW_REQUEST_MS) this.slow++;
      this.statuses[status] = (this.statuses[status] || 0) + 1;
      const remaining = burstRemaining == null ? NaN : Number(burstRemaining);
      if (!Number.isNaN(remaining)) {
        this.minBurstRemaining = this.minBurstRemaining == null ? remaining : Math.min(this.minBurstRemaining, remaining);
      }
    },
    summary() {
      const avg = this.count ? Math.round(this.totalMs / this.count) : 0;
      const statuses = Object.entries(this.statuses).map(([k, v]) => `${k}x${v}`).join(' ');
      return `${this.count} GHL request(s), avg ${avg}ms, max ${this.maxMs}ms, ${this.slow} slow (>=${SLOW_REQUEST_MS}ms), ` +
        `statuses ${statuses || 'none'}, lowest burst remaining ${this.minBurstRemaining ?? 'n/a'}`;
    },
  };
}

async function ghlGet(path, params = {}) {
  const url = new URL(`${BASE_URL}${path}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  });

  const res = await timedFetch(url, { headers: headers() });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GHL API error ${res.status} on ${path}: ${body}`);
  }

  return res.json();
}

async function ghlPost(path, body) {
  const res = await timedFetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on ${path}: ${errBody}`);
  }

  return res.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Searches contacts by name/email/phone. When ownerId is given, the search is scoped AT THE
 * GHL API LEVEL via a server-side assignedTo filter - NOT just filtered client-side after the
 * fact. This matters: the plain /contacts/ text search ranks matches globally across the whole
 * location, so a broker's own correctly-assigned contact can rank outside the top `limit`
 * results if enough other brokers' contacts share a similar name - a client-side-only filter
 * would then see zero results for that broker even though their contact genuinely exists and is
 * genuinely theirs (confirmed live: searching "jeffery" unscoped returned 6 contacts across 5
 * different owners before any filtering). Passing ownerId here means GHL itself only returns
 * that broker's own matches, so the broker's contact is never at risk of getting crowded out.
 */
export async function searchContacts(query, limit = 10, ownerId = null) {
  const data = ownerId
    ? await ghlPost('/contacts/search', {
        locationId: LOCATION_ID,
        pageLimit: limit,
        query,
        filters: [{ field: 'assignedTo', operator: 'eq', value: ownerId }],
      })
    : await ghlGet('/contacts/', { locationId: LOCATION_ID, query, limit });
  return (data.contacts || []).map((c) => ({
    id: c.id,
    name: c.contactName || `${c.firstName || ''} ${c.lastName || ''}`.trim(),
    email: c.email,
    phone: c.phone,
    assignedTo: c.assignedTo || null,
    priority: extractCustomField(c, PRIORITY_FIELD_ID),
    hot: extractHotFlag(c),
  }));
}

export async function getContactById(contactId) {
  const data = await ghlGet(`/contacts/${contactId}`);
  const c = data.contact || data;
  return {
    id: c.id,
    name: c.contactName || `${c.firstName || ''} ${c.lastName || ''}`.trim(),
    assignedTo: c.assignedTo || null,
    priority: extractCustomField(c, PRIORITY_FIELD_ID),
    hot: extractHotFlag(c),
    tags: c.tags || [],
  };
}

/**
 * Adds one or more tags to a contact. GHL merges with whatever tags already exist (confirmed in
 * production - never clobbers them), and is idempotent re-adding a tag that's already there.
 * Returns the contact's full tag list after the add.
 */
export async function addTagsToContact(contactId, tags) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/tags`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags }),
  });
  if (!res.ok) throw new Error(`GHL API error ${res.status} on add tags: ${await res.text()}`);
  const data = await res.json();
  return { tags: data.tags || [], tagsAdded: data.tagsAdded || [] };
}

/** Removes one or more tags from a contact. Removing a tag that isn't there is a no-op. */
export async function removeTagsFromContact(contactId, tags) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/tags`, {
    method: 'DELETE',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags }),
  });
  if (!res.ok) throw new Error(`GHL API error ${res.status} on remove tags: ${await res.text()}`);
  const data = await res.json();
  return { tags: data.tags || [], tagsRemoved: data.tagsRemoved || [] };
}

export async function getConversationById(conversationId) {
  const data = await ghlGet(`/conversations/${conversationId}`);
  const c = data.conversation || data;
  return { id: c.id, contactId: c.contactId };
}

export async function getConversationsForContact(contactId) {
  const data = await ghlGet('/conversations/search', { locationId: LOCATION_ID, contactId });
  return (data.conversations || []).map((c) => ({
    id: c.id,
    contactId: c.contactId,
    lastMessageDate: c.lastMessageDate,
    unreadCount: c.unreadCount,
  }));
}

// Emails in the conversation message list usually come back with NO body (or only a snippet).
// The full email lives on the dedicated email endpoint, keyed by the ID(s) in meta.email.messageIds;
// the generic single-message endpoint is the fallback. Every email is fetched (no cap) so the
// digest never misses one, and a failed fetch is logged and marked on the message instead of
// silently turning into an empty email.
async function fetchEmailDetail(m) {
  const emailIds = m.meta?.email?.messageIds || [];
  const errors = [];
  for (const emailId of [...emailIds].reverse()) {
    try {
      const data = await ghlGet(`/conversations/messages/email/${emailId}`);
      const e = data.emailMessage || data.email || data;
      if (e && (e.body || e.subject)) {
        return { body: e.body || '', subject: e.subject || null, from: e.from || null, to: e.to || null, cc: e.cc || null };
      }
    } catch (err) {
      errors.push(`email/${emailId}: ${err.message.slice(0, 120)}`);
    }
  }
  try {
    const single = await ghlGet(`/conversations/messages/${m.id}`);
    const msg = single.message || single;
    if (msg.body) return { body: msg.body, subject: msg.meta?.email?.subject || null, from: null, to: null, cc: null };
    errors.push('generic endpoint returned no body');
  } catch (err) {
    errors.push(`messages/${m.id}: ${err.message.slice(0, 120)}`);
  }
  console.warn(`Email body unavailable for message ${m.id}: ${errors.join(' | ')}`);
  return null;
}

// Raw GHL messages for one conversation, newest first, paged until `limit` messages.
async function listConversationMessagesRaw(conversationId, limit) {
  const all = [];
  let lastMessageId;
  while (all.length < limit) {
    const data = await ghlGet(`/conversations/${conversationId}/messages`, { limit: Math.min(100, limit - all.length), lastMessageId });
    const page = data.messages?.messages || (Array.isArray(data.messages) ? data.messages : []);
    all.push(...page);
    if (!data.messages?.nextPage || page.length === 0) break;
    lastMessageId = data.messages.lastMessageId;
  }
  return all;
}

/**
 * One conversation's messages (newest first, up to `limit`). Emails come back with their full
 * readable body, subject, from and to unless withEmailBodies is false (date/count-only callers).
 */
export async function getConversationMessages(conversationId, limit = 100, { withEmailBodies = true } = {}) {
  const messages = await listConversationMessagesRaw(conversationId, limit);

  const emailDetails = new Map();
  if (withEmailBodies) {
    for (const m of messages.filter((x) => x.messageType === 'TYPE_EMAIL')) {
      emailDetails.set(m.id, await fetchEmailDetail(m));
    }
  }

  return messages.map((m) => {
    const base = {
      id: m.id,
      type: m.messageType,
      direction: m.direction,
      dateAdded: m.dateAdded,
      body: m.body || null,
      status: m.status || null,
      durationSeconds: m.meta?.call?.duration ?? null,
    };
    if (m.messageType !== 'TYPE_EMAIL' || !withEmailBodies) return base;
    const detail = emailDetails.get(m.id);
    if (!detail) {
      return { ...base, body: m.body ? emailBodyToText(m.body).text : null, emailBodyUnavailable: true };
    }
    const { text, removedQuote, truncated } = emailBodyToText(detail.body || m.body || '');
    return {
      ...base,
      subject: detail.subject,
      from: detail.from,
      to: detail.to,
      cc: detail.cc,
      body: text || null,
      ...(removedQuote ? { quotedHistoryRemoved: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  });
}

/**
 * Returns the date of the most recent OUTBOUND message (broker -> lead)
 * across a contact's conversations, or null if there's never been one.
 * This is the real, automatic signal for "when did the broker last actually
 * contact this lead" - no manual field to remember to update, and it
 * reflects real activity rather than something a broker forgot to log.
 */
export async function getLastOutboundMessageDate(contactId) {
  const conversations = await getConversationsForContact(contactId);
  if (conversations.length === 0) return null;

  let latest = null;
  for (const convo of conversations) {
    const messages = await getConversationMessages(convo.id, 100, { withEmailBodies: false });
    const outbound = messages.filter((m) => m.direction === 'outbound');
    for (const m of outbound) {
      if (!latest || new Date(m.dateAdded) > new Date(latest)) {
        latest = m.dateAdded;
      }
    }
  }
  return latest;
}

/**
 * Checks whether a contact has ANY outbound call (broker -> lead, messageType TYPE_CALL) logged
 * across ALL of their conversation threads - not just the primary one, same thoroughness as
 * getLastOutboundMessageDate above. Used to catch a lead whose outcome is marked "Call
 * Performed" in GHL but who has no actual call record in the CRM at all - meaning the broker
 * called off-CRM (e.g. their personal cell) and there's nothing here to review. Returns the
 * most recent such call's { messageId, dateAdded }, or null if there's never been one.
 */
export async function getLastOutboundCallRecord(contactId) {
  const conversations = await getConversationsForContact(contactId);
  if (conversations.length === 0) return null;

  let latest = null;
  for (const convo of conversations) {
    const messages = await getConversationMessages(convo.id, 100, { withEmailBodies: false });
    const outboundCalls = messages.filter((m) => m.type === 'TYPE_CALL' && m.direction === 'outbound');
    for (const m of outboundCalls) {
      if (!latest || new Date(m.dateAdded) > new Date(latest.dateAdded)) {
        latest = { messageId: m.id, dateAdded: m.dateAdded, durationSeconds: m.durationSeconds };
      }
    }
  }
  return latest;
}

export async function getMessage(messageId) {
  const data = await ghlGet(`/conversations/messages/${messageId}`);
  const m = data.message || data;
  return { id: m.id, type: m.messageType, direction: m.direction, dateAdded: m.dateAdded, conversationId: m.conversationId || null };
}

export async function getCallTranscript(messageId) {
  const [transcriptData, messageMeta] = await Promise.all([
    ghlGet(`/conversations/locations/${LOCATION_ID}/messages/${messageId}/transcription`),
    getMessage(messageId).catch(() => null),
  ]);

  const segments = Array.isArray(transcriptData) ? transcriptData : transcriptData.transcription;
  const transcriptText = !Array.isArray(segments)
    ? (transcriptData.text || JSON.stringify(transcriptData))
    : segments.map((seg) => `[Speaker ${seg.speaker}] ${seg.transcript}`).join('\n');

  const directionNote = messageMeta?.direction === 'outbound'
    ? 'Call direction: OUTBOUND - the broker (365 Yachts) initiated this call, so the broker is the one who typically speaks first and introduces themselves.'
    : messageMeta?.direction === 'inbound'
    ? 'Call direction: INBOUND - the customer initiated this call.'
    : 'Call direction: unknown.';

  return `${directionNote}\n\nNote: speaker labels below are based on audio channel, not identity - use self-introductions in the dialogue to confirm who is speaking rather than assuming a fixed mapping.\n\n${transcriptText}`;
}

// /users/search leaves out some active location users (confirmed for Peter Shaarda and Shelly
// Melcher - both load fine by ID), so those are added explicitly by ID.
const EXTRA_USER_IDS = ['MBQ0PWk0hNfytP4eoohE', 'u4HBNud6rK0HyezX9l1a'];

export async function listUsers() {
  const data = await ghlGet('/users/search', { companyId: COMPANY_ID, locationId: LOCATION_ID });
  const users = (data.users || []).map((u) => ({
    id: u.id,
    name: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
    email: u.email,
  }));
  const seen = new Set(users.map((u) => u.id));
  for (const id of EXTRA_USER_IDS) {
    if (seen.has(id)) continue;
    const u = await ghlGet(`/users/${id}`);
    users.push({ id: u.id, name: `${u.firstName || ''} ${u.lastName || ''}`.trim(), email: u.email });
  }
  return users;
}

export async function getContactsByOwner(ownerId, limit = 100) {
  // Loops all pages rather than just the first - a broker with more than
  // `limit` assigned contacts used to have everything past page 1 silently
  // dropped. Stops as soon as a page comes back shorter than `limit` (no
  // more pages left); MAX_PAGES is just a safety net against an unexpected
  // API loop, not an expected real limit.
  const MAX_PAGES = 20;
  const allContacts = [];

  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await ghlPost('/contacts/search', {
      locationId: LOCATION_ID,
      page,
      pageLimit: limit,
      filters: [{ field: 'assignedTo', operator: 'eq', value: ownerId }],
    });

    const contacts = data.contacts || [];
    allContacts.push(...contacts);

    if (contacts.length < limit) break;
    if (page === MAX_PAGES) {
      console.warn(`getContactsByOwner: hit the ${MAX_PAGES}-page safety cap for owner ${ownerId} - some contacts may still be missing.`);
    }
  }

  return allContacts.map((c) => {
    const outcomeField = (c.customFields || []).find((f) => f.id === OUTCOME_FIELD_ID);
    return {
      id: c.id,
      name: c.contactName || `${c.firstName || ''} ${c.lastName || ''}`.trim(),
      dateAdded: c.dateAdded,
      outcome: outcomeField ? outcomeField.value : null,
      priority: extractCustomField(c, PRIORITY_FIELD_ID),
      hot: extractHotFlag(c),
    };
  });
}

export async function getBrokerLeadsOverview(ownerId) {
  const stats = createRequestStats();
  const started = Date.now();
  const overview = await requestStats.run(stats, () => buildBrokerLeadsOverview(ownerId));
  const failed = overview.filter((lead) => lead.error).length;
  console.log(
    `getBrokerLeadsOverview: owner ${ownerId} done in ${Math.round((Date.now() - started) / 1000)}s - ` +
      `${overview.length} contact(s), ${failed} failed; ${stats.summary()}.`
  );
  return overview;
}

async function buildBrokerLeadsOverview(ownerId) {
  const contacts = await getContactsByOwner(ownerId);
  console.log(`getBrokerLeadsOverview: fetched ${contacts.length} contact(s) for owner ${ownerId}.`);
  const overview = [];

  for (const contact of contacts) {
    try {
      const conversations = await getConversationsForContact(contact.id);
      if (conversations.length === 0) {
        overview.push({ ...contact, touches: 0, calls: 0, lastOutboundMessageDate: null, lastTouchDate: null });
        await sleep(150);
        continue;
      }
      // Every thread on the contact, not just the first: an email-only thread (or a second SMS
      // thread) is real activity and must count toward touches and the last-contact dates. Only
      // dates and counts are needed here, so email bodies aren't fetched.
      const messages = [];
      for (const convo of conversations) {
        messages.push(...(await getConversationMessages(convo.id, 100, { withEmailBodies: false })));
      }
      const calls = messages.filter((m) => m.type === 'TYPE_CALL');
      const emails = messages.filter((m) => m.type === 'TYPE_EMAIL');
      let lastOutboundMessageDate = null;
      let lastTouchDate = null;
      for (const m of messages) {
        if (!lastTouchDate || new Date(m.dateAdded) > new Date(lastTouchDate)) {
          lastTouchDate = m.dateAdded;
        }
        if (m.direction === 'outbound' && (!lastOutboundMessageDate || new Date(m.dateAdded) > new Date(lastOutboundMessageDate))) {
          lastOutboundMessageDate = m.dateAdded;
        }
      }
      // lastTouchDate: most recent message in EITHER direction - catches a lead whose only
      // recent activity was an inbound reply, or a follow-up that happened through an
      // untracked channel and never produced a logged outbound message. Used alongside
      // lastOutboundMessageDate specifically so a cost-saving pre-filter (skipping a deep
      // notes/timeline read on an obviously-dead lead) can't mistake "no logged outbound
      // message" for "no real activity" - see digest.js's morning digest instructions.
      overview.push({ ...contact, touches: messages.length, calls: calls.length, emails: emails.length, lastOutboundMessageDate, lastTouchDate });
    } catch (err) {
      overview.push({ ...contact, error: err.message });
    }
    await sleep(150);
  }

  return overview;
}

export async function listPipelines() {
  const data = await ghlGet('/opportunities/pipelines', { locationId: LOCATION_ID });
  return (data.pipelines || []).map((p) => ({
    id: p.id,
    name: p.name,
    stages: (p.stages || []).map((s) => ({ id: s.id, name: s.name })),
  }));
}

export async function getOpportunitiesByStage(pipelineId, stageId, limit = 100) {
  const data = await ghlGet('/opportunities/search', {
    location_id: LOCATION_ID,
    pipeline_id: pipelineId,
    pipeline_stage_id: stageId,
    limit,
  });

  return (data.opportunities || []).map((o) => ({
    id: o.id,
    contactId: o.contactId,
    name: o.name,
    assignedTo: o.assignedTo,
    status: o.status,
    monetaryValue: o.monetaryValue,
    updatedAt: o.updatedAt,
  }));
}

export async function getOpportunitiesForContact(contactId, limit = 20) {
  const data = await ghlGet('/opportunities/search', {
    location_id: LOCATION_ID,
    contact_id: contactId,
    limit,
  });

  return (data.opportunities || []).map((o) => ({
    id: o.id,
    contactId: o.contactId,
    name: o.name,
    pipelineId: o.pipelineId,
    pipelineStageId: o.pipelineStageId,
    assignedTo: o.assignedTo,
    status: o.status,
    monetaryValue: o.monetaryValue,
    updatedAt: o.updatedAt,
  }));
}

export async function updateOpportunityStage(opportunityId, pipelineStageId) {
  const res = await timedFetch(`${BASE_URL}/opportunities/${opportunityId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ pipelineStageId }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on update opportunity stage: ${errBody}`);
  }

  return res.json();
}

export async function updateOpportunityValue(opportunityId, monetaryValue) {
  const res = await timedFetch(`${BASE_URL}/opportunities/${opportunityId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ monetaryValue }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on update opportunity value: ${errBody}`);
  }

  return res.json();
}

/**
 * Creates a new opportunity (deal) in a pipeline/stage for an existing
 * contact. Use listPipelines to resolve pipelineId/pipelineStageId by name
 * first - same convention as updateOpportunityStage.
 */
export async function createOpportunity({ contactId, pipelineId, pipelineStageId, name, monetaryValue, source, assignedTo }) {
  const body = {
    locationId: LOCATION_ID,
    contactId,
    pipelineId,
    pipelineStageId,
    name,
    status: 'open',
    ...(monetaryValue !== undefined ? { monetaryValue } : {}),
    ...(source ? { source } : {}),
    ...(assignedTo ? { assignedTo } : {}),
  };

  const res = await timedFetch(`${BASE_URL}/opportunities/`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on create opportunity: ${errBody}`);
  }

  const data = await res.json();
  const o = data.opportunity || data;
  return {
    id: o.id,
    contactId: o.contactId,
    name: o.name,
    pipelineId: o.pipelineId,
    pipelineStageId: o.pipelineStageId,
    monetaryValue: o.monetaryValue,
    status: o.status,
  };
}

/**
 * Creates a brand new contact/lead in GHL. assignedTo is optional - a
 * contact can be created unassigned (e.g. leadership with no GHL user
 * account of their own, so there's no one to assign it to).
 *
 * GHL blocks creating a second contact with the same phone/email when the
 * location has duplicate-contact prevention on (true here) - it responds
 * with a 400 whose body carries the EXISTING contact's ID rather than a
 * plain validation error. Surface that distinctly (via err.existingContactId)
 * so the caller can report "this person's already in the CRM" instead of a
 * generic failure.
 */
export async function createContact({ firstName, lastName, phone, email, assignedTo, source }) {
  const body = {
    locationId: LOCATION_ID,
    firstName,
    ...(lastName ? { lastName } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(assignedTo ? { assignedTo } : {}),
    source: source || 'AI Assistant',
  };

  const res = await timedFetch(`${BASE_URL}/contacts/`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const existingId = data?.meta?.contactId;
    if (res.status === 400 && existingId) {
      const err = new Error(`A contact with this phone/email already exists in GHL (id ${existingId}) - duplicate contacts are blocked on this account.`);
      err.existingContactId = existingId;
      throw err;
    }
    throw new Error(`GHL API error ${res.status} on create contact: ${JSON.stringify(data)}`);
  }

  const c = data.contact || data;
  return {
    id: c.id,
    name: c.contactName || `${c.firstName || ''} ${c.lastName || ''}`.trim(),
    phone: c.phone || null,
    email: c.email || null,
    assignedTo: c.assignedTo || null,
    source: c.source || null,
  };
}

export async function reassignContact(contactId, newAssignedToUserId) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ assignedTo: newAssignedToUserId }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on reassign contact: ${errBody}`);
  }

  return res.json();
}

export async function createTask(contactId, { title, body, assignedTo, dueDate }) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/tasks`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, assignedTo, dueDate, completed: false }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on create task: ${errBody}`);
  }

  return res.json();
}

export async function updateTask(contactId, taskId, { title, body, dueDate } = {}) {
  const update = {};
  if (title !== undefined) update.title = title;
  if (body !== undefined) update.body = body;
  if (dueDate !== undefined) update.dueDate = dueDate;

  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/tasks/${taskId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on update task: ${errBody}`);
  }

  return res.json();
}

export async function completeTask(contactId, taskId) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/tasks/${taskId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ completed: true }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on complete task: ${errBody}`);
  }

  return res.json();
}

export async function createNote(contactId, { body, userId }) {
  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}/notes`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body, userId }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on create note: ${errBody}`);
  }

  return res.json();
}

export async function getContactNotes(contactId) {
  const data = await ghlGet(`/contacts/${contactId}/notes`);
  return (data.notes || data || []).map((n) => ({
    id: n.id,
    body: n.body,
    dateAdded: n.dateAdded,
    createdBy: n.userId || n.createdBy || null,
  }));
}

export async function getContactTasks(contactId) {
  const data = await ghlGet(`/contacts/${contactId}/tasks`);
  return (data.tasks || data || []).map((t) => ({
    id: t.id,
    title: t.title,
    body: t.body,
    dueDate: t.dueDate,
    completed: !!t.completed,
    assignedTo: t.assignedTo,
  }));
}

/**
 * Updates a lead's priority and/or hot flag. Pass either or both -
 * whichever is provided gets written, the other is left untouched.
 * @param {string} contactId
 * @param {{priority?: string, hot?: boolean}} updates
 */
export async function updateLeadStatus(contactId, { priority, hot } = {}) {
  const customFields = [];

  if (priority !== undefined) {
    if (!PRIORITY_FIELD_ID) {
      throw new Error('GHL_LEAD_TEMPERATURE_FIELD_ID is not configured - the Lead Priority custom field ID must be set in .env before this can be used.');
    }
    customFields.push({ id: PRIORITY_FIELD_ID, value: priority });
  }

  if (hot !== undefined) {
    if (!HOT_FLAG_FIELD_ID) {
      throw new Error('GHL_HOT_LEAD_FIELD_ID is not configured - the Hot Lead custom field ID must be set in .env before this can be used.');
    }
    // This is a RADIO field with a single option "Hot Lead" - GHL's flag
    // pattern elsewhere in this account (see "Called Lead", "Self Generated
    // Deal"). RADIO fields store a plain string value, not an array like
    // checkboxes - set to the option label to flag, empty string to clear.
    customFields.push({ id: HOT_FLAG_FIELD_ID, value: hot ? 'Hot Lead' : '' });
  }

  if (customFields.length === 0) {
    throw new Error('updateLeadStatus called with neither priority nor hot - nothing to update.');
  }

  const res = await timedFetch(`${BASE_URL}/contacts/${contactId}`, {
    method: 'PUT',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ customFields }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on update lead status: ${errBody}`);
  }

  return res.json();
}
// Sends one SMS to a contact. GHL sends it from the contact's assigned user's number, which is
// the behavior we verified in production. Refuses contacts with no phone or SMS opt-out on file.
export async function sendSmsToContact(contactId, message) {
  const contactRes = await timedFetch(`${BASE_URL}/contacts/${contactId}`, { headers: headers() });
  if (!contactRes.ok) throw new Error(`Could not load contact ${contactId} (${contactRes.status}).`);
  const contact = (await contactRes.json()).contact;
  if (!contact?.phone) throw new Error('This contact has no phone number on file.');
  if (contact.dnd === true || contact.dndSettings?.SMS?.status === 'active') {
    throw new Error('This contact has opted out of SMS (do not disturb is on).');
  }

  const res = await timedFetch(`${BASE_URL}/conversations/messages`, {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'SMS', contactId, message }),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GHL API error ${res.status} on send SMS: ${errBody}`);
  }
  const data = await res.json();
  return { messageId: data.messageId || data.id || null, conversationId: data.conversationId || null };
}
