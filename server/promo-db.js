import crypto from 'node:crypto';
import dns from 'node:dns';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

let tableReadyPromise = null;

function getSql() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not configured');
  }
  return neon(url);
}

export async function ensurePromoTable() {
  if (!tableReadyPromise) {
    tableReadyPromise = (async () => {
      const sql = getSql();
      await sql`
        CREATE TABLE IF NOT EXISTS promo_submissions (
          id TEXT PRIMARY KEY,
          reference TEXT UNIQUE NOT NULL,
          submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          first_name TEXT NOT NULL,
          last_name TEXT NOT NULL,
          email TEXT NOT NULL,
          phone TEXT NOT NULL,
          dogs TEXT,
          notes TEXT,
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          original_total_cents INTEGER NOT NULL DEFAULT 0,
          savings_total_cents INTEGER NOT NULL DEFAULT 0,
          estimated_charge_cents INTEGER NOT NULL DEFAULT 0,
          monthly_cents INTEGER NOT NULL DEFAULT 0,
          authorized BOOLEAN NOT NULL DEFAULT TRUE
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_promo_submissions_submitted_at
        ON promo_submissions (submitted_at DESC)
      `;
    })().catch((err) => {
      tableReadyPromise = null;
      throw err;
    });
  }
  return tableReadyPromise;
}

function mapRow(row) {
  return {
    id: row.id,
    reference: row.reference,
    submittedAt:
      row.submitted_at instanceof Date
        ? row.submitted_at.toISOString()
        : String(row.submitted_at),
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    dogs: row.dogs ?? null,
    notes: row.notes ?? null,
    items: Array.isArray(row.items) ? row.items : [],
    originalTotalCents: Number(row.original_total_cents) || 0,
    savingsTotalCents: Number(row.savings_total_cents) || 0,
    estimatedChargeCents: Number(row.estimated_charge_cents) || 0,
    monthlyCents: Number(row.monthly_cents) || 0,
    authorized: Boolean(row.authorized),
  };
}

export async function listPromoSubmissionsFromNeon() {
  await ensurePromoTable();
  const sql = getSql();
  const rows = await sql`
    SELECT
      id,
      reference,
      submitted_at,
      first_name,
      last_name,
      email,
      phone,
      dogs,
      notes,
      items,
      original_total_cents,
      savings_total_cents,
      estimated_charge_cents,
      monthly_cents,
      authorized
    FROM promo_submissions
    ORDER BY submitted_at DESC
    LIMIT 1000
  `;
  return rows.map(mapRow);
}

function generateReference() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'HT-';
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  return code;
}

export async function insertPromoSubmissionToNeon(payload) {
  await ensurePromoTable();
  const sql = getSql();

  const firstName = String(payload?.firstName || '').trim();
  const lastName = String(payload?.lastName || '').trim();
  const email = String(payload?.email || '').trim();
  const phone = String(payload?.phone || '').trim();

  if (!firstName || !lastName || !email || !phone) {
    throw new Error('Missing required fields: firstName, lastName, email, phone');
  }

  const id = payload?.id ? String(payload.id) : crypto.randomUUID();
  const submittedAt = payload?.submittedAt
    ? new Date(payload.submittedAt).toISOString()
    : new Date().toISOString();
  const dogs = payload?.dogs ? String(payload.dogs).trim() : null;
  const notes = payload?.notes ? String(payload.notes).trim() : null;
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const originalTotalCents = Math.round(Number(payload?.originalTotalCents) || 0);
  const savingsTotalCents = Math.round(Number(payload?.savingsTotalCents) || 0);
  const estimatedChargeCents = Math.round(Number(payload?.estimatedChargeCents) || 0);
  const monthlyCents = Math.round(Number(payload?.monthlyCents) || 0);
  const authorized = payload?.authorized === undefined ? true : Boolean(payload.authorized);

  const hasExplicitRef = Boolean(payload?.reference && String(payload.reference).trim());
  let reference = hasExplicitRef ? String(payload.reference).trim() : generateReference();

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const inserted = await sql`
        INSERT INTO promo_submissions (
          id,
          reference,
          submitted_at,
          first_name,
          last_name,
          email,
          phone,
          dogs,
          notes,
          items,
          original_total_cents,
          savings_total_cents,
          estimated_charge_cents,
          monthly_cents,
          authorized
        ) VALUES (
          ${id},
          ${reference},
          ${submittedAt},
          ${firstName},
          ${lastName},
          ${email},
          ${phone},
          ${dogs},
          ${notes},
          ${JSON.stringify(items)}::jsonb,
          ${originalTotalCents},
          ${savingsTotalCents},
          ${estimatedChargeCents},
          ${monthlyCents},
          ${authorized}
        )
        ON CONFLICT (reference) DO NOTHING
        RETURNING *
      `;
      if (inserted.length > 0) {
        return mapRow(inserted[0]);
      }
      if (hasExplicitRef) {
        const existing = await sql`
          SELECT * FROM promo_submissions WHERE reference = ${reference} LIMIT 1
        `;
        if (existing.length > 0) return mapRow(existing[0]);
      }
      reference = generateReference();
    } catch (err) {
      if (attempt === 4) throw err;
      reference = generateReference();
    }
  }
  throw new Error('Failed to generate unique promo submission reference');
}

export function verifyPromoApiSecret(headers) {
  const expected = process.env.SUBMISSIONS_API_SECRET || '';
  if (!expected) {
    return { ok: false, status: 500, error: 'SUBMISSIONS_API_SECRET is not configured' };
  }
  const authHeader = headers?.authorization || headers?.Authorization || '';
  const xSecret = headers?.['x-api-secret'] || headers?.['X-Api-Secret'] || '';
  let provided = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    provided = authHeader.slice(7).trim();
  } else if (typeof xSecret === 'string') {
    provided = xSecret.trim();
  }

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

export function submissionsToCsv(submissions) {
  const escapeCsv = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    'reference',
    'submittedAt',
    'firstName',
    'lastName',
    'email',
    'phone',
    'dogs',
    'notes',
    'originalTotalCents',
    'savingsTotalCents',
    'estimatedChargeCents',
    'monthlyCents',
    'authorized',
    'items',
  ];
  const rows = submissions.map((s) =>
    [
      s.reference,
      s.submittedAt,
      s.firstName,
      s.lastName,
      s.email,
      s.phone,
      s.dogs ?? '',
      s.notes ?? '',
      s.originalTotalCents,
      s.savingsTotalCents,
      s.estimatedChargeCents,
      s.monthlyCents,
      s.authorized,
      JSON.stringify(s.items),
    ]
      .map(escapeCsv)
      .join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

export async function handlePromoSubmissionsNodeReq(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-secret');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const auth = verifyPromoApiSecret(req.headers);
  if (!auth.ok) {
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = auth.status;
    res.end(JSON.stringify({ error: auth.error }));
    return;
  }

  if (req.method === 'GET') {
    try {
      const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const submissions = await listPromoSubmissionsFromNeon();
      if (parsed.searchParams.get('format') === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="promo-submissions.csv"');
        res.statusCode = 200;
        res.end(submissionsToCsv(submissions));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ count: submissions.length, submissions }));
    } catch (err) {
      console.error('[API Error] GET /api/promo-submissions:', err);
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message || 'Failed to load promo submissions' }));
    }
    return;
  }

  if (req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const submission = await insertPromoSubmissionToNeon(payload);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 201;
        res.end(JSON.stringify({ ok: true, submission }));
      } catch (err) {
        console.error('[API Error] POST /api/promo-submissions:', err);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = err.message?.startsWith('Missing required') ? 400 : 500;
        res.end(JSON.stringify({ error: err.message || 'Failed to save promo submission' }));
      }
    });
    return;
  }

  res.setHeader('Content-Type', 'application/json');
  res.statusCode = 405;
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}
