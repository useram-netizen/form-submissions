import dns from 'node:dns';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { listPromoSubmissionsFromNeon } from './promo-db.js';

// Force IPv4 lookup first on Windows to avoid Cloudflare IPv6 connection timeouts
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const GHL_API_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';
const GHL_API_TOKEN = process.env.GHL_API_TOKEN;
const GHL_LOCATION_ID = process.env.GHL_LOCATION_ID;
const PROMO_API_URL = (process.env.PROMO_API_URL || '').replace(/\/$/, '');
const SUBMISSIONS_API_SECRET = process.env.SUBMISSIONS_API_SECRET || '';

if (!GHL_API_TOKEN || !GHL_LOCATION_ID) {
  console.warn('[GHL] Warning: GHL_API_TOKEN or GHL_LOCATION_ID not set in .env!');
}

function formatCents(cents) {
  const num = Number(cents);
  if (!Number.isFinite(num)) return '$0.00';
  return `$${(num / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function fetchExternalPromoSubmissions() {
  // Primary: read directly from Neon Postgres (always-on, zero vibepreview cold-start 522s)
  if (process.env.DATABASE_URL) {
    try {
      return await listPromoSubmissionsFromNeon();
    } catch (err) {
      console.error('[Neon Promo DB Error] Failed to read promo_submissions from Neon:', err.message);
      // Fall through to legacy HTTP feed if configured
    }
  }

  if (!PROMO_API_URL || !SUBMISSIONS_API_SECRET) {
    return [];
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(`${PROMO_API_URL}/api/submissions`, {
      headers: {
        Authorization: `Bearer ${SUBMISSIONS_API_SECRET}`,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      throw new Error(`Promo API returned ${res.status}`);
    }
    const data = await res.json();
    return Array.isArray(data.submissions) ? data.submissions : [];
  } catch (err) {
    console.error('[Promo API Error] Failed to fetch external Holiday Promo submissions:', err.message);
    return [];
  }
}

async function ghlFetch(endpoint, options = {}, retries = 2) {
  const url = `${GHL_API_BASE}${endpoint}`;
  const headers = {
    Authorization: `Bearer ${GHL_API_TOKEN}`,
    Version: GHL_API_VERSION,
    'Content-Type': 'application/json',
    ...options.headers,
  };

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(url, { ...options, headers, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`GHL [${options.method || 'GET'}] ${endpoint} failed (${res.status}): ${errorText}`);
      }
      return await res.json();
    } catch (err) {
      if (attempt < retries) {
        console.warn(`[GHL Retry] ${endpoint} failed (attempt ${attempt}/${retries}): ${err.message}. Retrying in 1s...`);
        await new Promise((r) => setTimeout(r, 1000));
      } else {
        throw err;
      }
    }
  }
}

// Canonical form definitions to map form names to pipelines
const FORM_MAP = [
  {
    key: 'internalFreeDay',
    nameMatch: 'internal',
    displayName: 'Internal - Free Day',
    pipelineMatch: 'Internal - Free Day Form Status',
  },
  {
    key: 'freeDay',
    nameMatch: 'free day',
    displayName: 'Free Day',
    pipelineMatch: 'Free Day Form Status',
  },
  {
    key: 'generalInquiry',
    nameMatch: 'general inquiry',
    displayName: 'General Inquiry',
    pipelineMatch: 'General Inquiry Form Status',
  },
  {
    key: 'trainingConsultation',
    nameMatch: 'training',
    displayName: 'Training',
    pipelineMatch: 'Training Consultation Form Status',
  },
  {
    key: 'groomingCalendar',
    nameMatch: 'grooming',
    displayName: 'Grooming Calendar',
    pipelineMatch: 'Grooming Calendar Form Status',
  },
  {
    key: 'blackFriday',
    nameMatch: 'black friday',
    displayName: 'Black Friday',
    pipelineMatch: 'Black Friday Form Status',
  },
  {
    key: 'feedback',
    nameMatch: 'feedback',
    displayName: 'Feedback',
    pipelineMatch: null,
  },
];

const IGNORED_KEYS = new Set([
  'formid',
  'location_id',
  'locationid',
  'sessionid',
  'eventdata',
  'timezone',
  'fieldsorisequance',
  'submissionid',
  'signaturehash',
  'ip',
  'terms_and_conditions',
  'parentid',
  'parentname',
  'medium',
  'mediumid',
  'button',
  'header',
  'image',
  'divider',
  'spacer',
  'captcha',
  // Calendar widget internal metadata
  'formaction',
  'calendarname',
  'calendar_name',
  'datefielddetails',
  'date_field_details',
  'internalsource',
  'internal_source',
  'source',
  'selected_timezone',
  // Contact basics already displayed at top of Drawer
  'first_name',
  'last_name',
  'email',
  'phone',
]);

export async function fetchSubmissionsDashboard() {
  const t0 = Date.now();
  console.log(`\n======================================================`);
  console.log(`[CRM Fetch] Starting full sync for location: ${GHL_LOCATION_ID}`);

  // Step 1: Parallel fetch of forms, pipelines, custom fields, page 1 of submissions, and external Holiday Promo submissions
  console.log(`[CRM Step 1] Fetching forms, pipelines, custom fields, submissions, and external Holiday Promo feed...`);
  const [formsRes, pipelinesRes, customFieldsRes, subPage1, externalPromoSubs] = await Promise.all([
    ghlFetch(`/forms/?locationId=${GHL_LOCATION_ID}&limit=100`).catch((err) => {
      console.error('[CRM Error] /forms/ failed:', err.message);
      return { forms: [] };
    }),
    ghlFetch(`/opportunities/pipelines?locationId=${GHL_LOCATION_ID}`).catch((err) => {
      console.error('[CRM Error] /opportunities/pipelines failed:', err.message);
      return { pipelines: [] };
    }),
    ghlFetch(`/locations/${GHL_LOCATION_ID}/customFields`).catch((err) => {
      console.error('[CRM Error] /customFields failed:', err.message);
      return { customFields: [] };
    }),
    ghlFetch(`/forms/submissions?locationId=${GHL_LOCATION_ID}&startAt=2020-01-01&limit=100&page=1`),
    fetchExternalPromoSubmissions(),
  ]);

  const allSubmissions = [...(subPage1.submissions || [])];
  const totalInCrm = subPage1.meta?.total || allSubmissions.length;
  const totalPagesNeeded = Math.ceil(totalInCrm / 100);

  console.log(`[CRM Submissions] CRM reported all-time total: ${totalInCrm} submissions (${totalPagesNeeded} pages)`);

  // If there are more pages, fetch ALL remaining pages in parallel
  if (totalPagesNeeded > 1) {
    const remainingPageNumbers = [];
    for (let p = 2; p <= totalPagesNeeded; p++) {
      remainingPageNumbers.push(p);
    }
    console.log(`[CRM Submissions] Fetching remaining pages in parallel:`, remainingPageNumbers);
    const remainingPages = await Promise.all(
      remainingPageNumbers.map((p) =>
        ghlFetch(`/forms/submissions?locationId=${GHL_LOCATION_ID}&startAt=2020-01-01&limit=100&page=${p}`).catch((err) => {
          console.error(`[CRM Error] Failed to fetch page ${p}:`, err.message);
          return { submissions: [] };
        })
      )
    );
    for (const pRes of remainingPages) {
      if (pRes.submissions) allSubmissions.push(...pRes.submissions);
    }
  }

  console.log(`[CRM Step 1 Done] Total submissions fetched: ${allSubmissions.length} of ${totalInCrm} in ${Date.now() - t0}ms`);

  // Step 2: Build Custom Fields label map
  const fieldLabelMap = new Map();
  for (const field of customFieldsRes.customFields || []) {
    fieldLabelMap.set(field.id, field.name);
    if (field.fieldKey) fieldLabelMap.set(field.fieldKey, field.name);
  }

  // Step 3: Map pipelines and stages
  const pipelines = pipelinesRes.pipelines || [];
  const pipelineById = new Map();
  const stagesById = new Map();
  const statusPipelines = [];

  for (const p of pipelines) {
    pipelineById.set(p.id, p);
    for (const s of p.stages || []) {
      stagesById.set(s.id, { stageName: s.name, pipelineId: p.id, pipelineName: p.name });
    }
    if (p.name.toLowerCase().includes('status')) {
      statusPipelines.push(p);
    }
  }

  // Step 4: Parallel fetch of opportunities across all status pipelines
  console.log(`[CRM Step 2] Fetching opportunities across ${statusPipelines.length} status pipelines...`);
  const oppResults = await Promise.all(
    statusPipelines.map((p) =>
      ghlFetch(`/opportunities/search?location_id=${GHL_LOCATION_ID}&pipeline_id=${p.id}&limit=100`)
        .then((r) => ({ pipelineId: p.id, opps: r.opportunities || [] }))
        .catch((err) => {
          console.error(`[CRM Error] Opp search for pipeline ${p.name} failed:`, err.message);
          return { pipelineId: p.id, opps: [] };
        })
    )
  );

  let totalOpps = 0;
  // Key: contactId:pipelineId -> opp, fallback contactId -> opp, plus email/phone indexes for external forms
  const oppsByContactAndPipeline = new Map();
  const oppsByContact = new Map();
  const oppsByEmailAndPipeline = new Map();
  const oppsByPhoneAndPipeline = new Map();

  const normalizePhone = (p) => String(p || '').replace(/\D/g, '').slice(-10);

  for (const res of oppResults) {
    totalOpps += res.opps.length;
    for (const opp of res.opps) {
      if (opp.contact?.id) {
        oppsByContactAndPipeline.set(`${opp.contact.id}:${res.pipelineId}`, opp);
        if (!oppsByContact.has(opp.contact.id)) {
          oppsByContact.set(opp.contact.id, opp);
        }
      }
      if (opp.contact?.email) {
        const emailKey = `${opp.contact.email.trim().toLowerCase()}:${res.pipelineId}`;
        if (!oppsByEmailAndPipeline.has(emailKey)) {
          oppsByEmailAndPipeline.set(emailKey, opp);
        }
      }
      if (opp.contact?.phone) {
        const phoneDigits = normalizePhone(opp.contact.phone);
        if (phoneDigits) {
          const phoneKey = `${phoneDigits}:${res.pipelineId}`;
          if (!oppsByPhoneAndPipeline.has(phoneKey)) {
            oppsByPhoneAndPipeline.set(phoneKey, opp);
          }
        }
      }
    }
  }
  console.log(`[CRM Step 2 Done] Opportunities resolved: ${totalOpps} across pipelines in ${Date.now() - t0}ms`);

  // Step 5: Build form mapping
  const forms = formsRes.forms || [];
  const formById = new Map();
  for (const f of forms) {
    const fLower = (f.name || '').toLowerCase();
    const config = FORM_MAP.find((m) => fLower.includes(m.nameMatch)) || {
      key: f.id,
      displayName: f.name || 'Custom Form',
      pipelineMatch: null,
    };
    
    // Find matching pipeline for this form
    let matchedPipeline = null;
    if (config.pipelineMatch) {
      matchedPipeline = pipelines.find((p) => p.name.toLowerCase() === config.pipelineMatch.toLowerCase());
    }

    formById.set(f.id, {
      id: f.id,
      name: f.name || 'Unnamed Form',
      displayName: config.displayName,
      pipeline: matchedPipeline || null,
    });
  }

  // Step 6: Process and normalize all submissions
  const allServicesSet = new Set();
  const allStatusesSet = new Set();

  let matchedStatusesCount = 0;

  const normalizedSubmissions = allSubmissions.map((raw) => {
    const formInfo = formById.get(raw.formId) || {
      id: raw.formId,
      name: raw.form?.name || 'Custom Form',
      displayName: raw.form?.name || 'Custom Form',
      pipeline: null,
    };

    const others = raw.others || {};

    // Extract Contact Info
    const firstName = others.first_name || '';
    const lastName = others.last_name || '';
    const fullName = (firstName || lastName) ? `${firstName} ${lastName}`.trim() : (raw.name || 'Unknown');
    const email = raw.email || others.email || null;
    const phone = others.phone || raw.phone || null;

    // Extract Service
    let service = null;
    for (const [k, v] of Object.entries(others)) {
      const kLower = k.toLowerCase();
      const label = (fieldLabelMap.get(k) || '').toLowerCase();
      if ((kLower.includes('service') || label.includes('service')) && v && typeof v === 'string') {
        service = v.trim();
        break;
      }
    }
    if (service) allServicesSet.add(service);

    // Extract Fields for Drawer
    const fields = [];
    for (const [k, v] of Object.entries(others)) {
      if (IGNORED_KEYS.has(k.toLowerCase()) || IGNORED_KEYS.has(k)) continue;
      if (v === null || v === undefined || v === '') continue;
      const label = fieldLabelMap.get(k) || k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      let val = typeof v === 'object' ? JSON.stringify(v) : String(v);
      if (k.toLowerCase() === 'selected_slot' && typeof v === 'string') {
        const d = new Date(v);
        if (!isNaN(d.getTime())) {
          val = d.toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });
        }
      }
      fields.push({ key: k, label, value: val });
    }

    // Match Opportunity & Status
    let matchedOpp = null;
    if (formInfo.pipeline) {
      matchedOpp = oppsByContactAndPipeline.get(`${raw.contactId}:${formInfo.pipeline.id}`);
    }
    if (!matchedOpp && raw.contactId) {
      matchedOpp = oppsByContact.get(raw.contactId);
    }

    let statusValue = '—';
    let pipelineStageId = null;
    let opportunityId = matchedOpp?.id || null;
    let pipelineId = formInfo.pipeline?.id || matchedOpp?.pipelineId || null;

    if (matchedOpp && matchedOpp.pipelineStageId) {
      const stageInfo = stagesById.get(matchedOpp.pipelineStageId);
      if (stageInfo) {
        statusValue = stageInfo.stageName;
        pipelineStageId = matchedOpp.pipelineStageId;
        matchedStatusesCount++;
      }
    }

    // Fallback: check contact custom fields in others if present
    if (statusValue === '—') {
      for (const [k, v] of Object.entries(others)) {
        const fieldName = (fieldLabelMap.get(k) || '').toLowerCase();
        if (fieldName.includes('status') && typeof v === 'string' && v.trim()) {
          statusValue = v.trim();
          matchedStatusesCount++;
          break;
        }
      }
    }

    if (statusValue !== '—') {
      allStatusesSet.add(statusValue);
    }

    // Available stages for dropdown
    const availableStages = formInfo.pipeline?.stages || [];

    return {
      id: raw.id || raw.submissionId || Math.random().toString(36).substring(7),
      submissionId: raw.submissionId || raw.id,
      contactId: raw.contactId,
      submittedAt: raw.createdAt || raw.dateAdded || new Date().toISOString(),
      formId: raw.formId,
      formName: formInfo.name,
      formDisplayName: formInfo.displayName,
      contact: {
        name: fullName,
        email,
        phone,
      },
      service,
      status: statusValue,
      pipelineId,
      pipelineStageId,
      opportunityId,
      availableStages,
      fields,
    };
  });

  // Step 7: Merge external Holiday Promo submissions (from AI Studio Cloud API)
  const holidayPipeline =
    pipelines.find((p) => p.name.toLowerCase() === 'holiday promo form status') || null;
  const holidayStages = holidayPipeline?.stages || [];

  for (const promo of externalPromoSubs) {
    const email = promo.email ? String(promo.email).trim() : null;
    const phone = promo.phone ? String(promo.phone).trim() : null;
    const fullName = `${promo.firstName || ''} ${promo.lastName || ''}`.trim() || 'Unknown';

    let matchedOpp = null;
    if (holidayPipeline && email) {
      matchedOpp = oppsByEmailAndPipeline.get(`${email.toLowerCase()}:${holidayPipeline.id}`) || null;
    }
    if (!matchedOpp && holidayPipeline && phone) {
      const digits = normalizePhone(phone);
      if (digits) matchedOpp = oppsByPhoneAndPipeline.get(`${digits}:${holidayPipeline.id}`) || null;
    }

    let statusValue = '—';
    let pipelineStageId = null;
    const opportunityId = matchedOpp?.id || null;
    const contactId = matchedOpp?.contact?.id || null;
    const pipelineId = holidayPipeline?.id || matchedOpp?.pipelineId || null;

    if (matchedOpp?.pipelineStageId) {
      const stageInfo = stagesById.get(matchedOpp.pipelineStageId);
      if (stageInfo) {
        statusValue = stageInfo.stageName;
        pipelineStageId = matchedOpp.pipelineStageId;
        matchedStatusesCount++;
      }
    }

    if (statusValue !== '—') {
      allStatusesSet.add(statusValue);
    }

    const items = Array.isArray(promo.items) ? promo.items : [];
    const orderLinesText = items
      .map((item) => {
        const qty = item.quantity ?? 1;
        const unitNote = item.unit ? ` · ${item.unit}` : '';
        const fromNote = item.fromPrice ? ' (starting price)' : '';
        const category = item.categoryTitle ? `${item.categoryTitle}${unitNote}` : '';
        return `${qty}x ${item.name}${category ? ` (${category})` : ''} — ${formatCents(item.discountedCents)} (was ${formatCents(item.originalCents)})${fromNote}`;
      })
      .join('\n');

    const fields = [];
    if (promo.reference) fields.push({ key: 'reference', label: 'Promo Reference', value: String(promo.reference) });
    if (promo.dogs) fields.push({ key: 'dogs', label: 'Dog Name(s) and Size', value: String(promo.dogs) });
    if (promo.notes) fields.push({ key: 'notes', label: 'Notes or Questions', value: String(promo.notes) });
    if (orderLinesText) fields.push({ key: 'items', label: `Order Items (${items.length})`, value: orderLinesText });
    if (promo.originalTotalCents != null) {
      fields.push({ key: 'originalTotalCents', label: 'Original Total', value: formatCents(promo.originalTotalCents) });
    }
    if (promo.savingsTotalCents != null) {
      fields.push({ key: 'savingsTotalCents', label: 'Total Savings (25%)', value: `-${formatCents(promo.savingsTotalCents)}` });
    }
    if (promo.estimatedChargeCents != null) {
      fields.push({ key: 'estimatedChargeCents', label: 'Estimated Charge', value: formatCents(promo.estimatedChargeCents) });
    }
    if (promo.monthlyCents > 0) {
      fields.push({ key: 'monthlyCents', label: 'Monthly Billing Portion', value: formatCents(promo.monthlyCents) });
    }
    fields.push({
      key: 'authorized',
      label: 'Charge Authorization',
      value: promo.authorized ? 'Authorized' : 'Not Authorized',
    });

    normalizedSubmissions.push({
      id: promo.id || promo.reference || Math.random().toString(36).substring(7),
      submissionId: promo.reference || promo.id,
      contactId,
      submittedAt: promo.submittedAt || new Date().toISOString(),
      formId: 'happy-tails-holiday-promo',
      formName: 'Happy Tails Holiday Promo Inquiry',
      formDisplayName: 'Holiday Promo',
      contact: {
        name: fullName,
        email,
        phone,
      },
      service: null,
      status: statusValue,
      pipelineId,
      pipelineStageId,
      opportunityId,
      availableStages: holidayStages,
      fields,
    });
  }
  console.log(`[Promo Feed] Merged ${externalPromoSubs.length} external Holiday Promo submissions`);

  // Sort descending by submittedAt
  normalizedSubmissions.sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());

  const elapsed = Date.now() - t0;
  console.log(`[CRM Complete] Done in ${elapsed}ms! Processed ${normalizedSubmissions.length} submissions (${matchedStatusesCount} with status)`);
  console.log(`======================================================\n`);

  return {
    submissions: normalizedSubmissions,
    total: normalizedSubmissions.length,
    services: Array.from(allServicesSet).sort(),
    statuses: Array.from(allStatusesSet).sort(),
    forms: Array.from(new Set(normalizedSubmissions.map((s) => s.formDisplayName))).sort(),
    locationId: GHL_LOCATION_ID,
    elapsedMs: elapsed,
  };
}

export async function updateSubmissionStatus({ contactId, contactName, pipelineId, stageId, opportunityId }) {
  console.log(`[GHL Update Status] oppId=${opportunityId} pipelineId=${pipelineId} stageId=${stageId}`);

  if (opportunityId) {
    // Update existing opportunity
    const res = await ghlFetch(`/opportunities/${opportunityId}`, {
      method: 'PUT',
      body: JSON.stringify({
        pipelineStageId: stageId,
      }),
    });
    return { success: true, opportunityId, stageId, result: res };
  } else if (pipelineId && contactId) {
    // Create new opportunity if one didn't exist
    const res = await ghlFetch(`/opportunities/`, {
      method: 'POST',
      body: JSON.stringify({
        name: contactName || 'Form Submission Lead',
        pipelineId,
        pipelineStageId: stageId,
        locationId: GHL_LOCATION_ID,
        contactId,
      }),
    });
    return { success: true, opportunityId: res.opportunity?.id || null, stageId, result: res };
  } else {
    throw new Error('Cannot update status: missing opportunityId and (pipelineId + contactId)');
  }
}

