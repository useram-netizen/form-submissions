import dns from 'node:dns';
import {
  insertPromoSubmissionToNeon,
  listPromoSubmissionsFromNeon,
  submissionsToCsv,
  verifyPromoApiSecret,
} from '../server/promo-db.js';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-secret');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const auth = verifyPromoApiSecret(req.headers);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  if (req.method === 'GET') {
    try {
      const submissions = await listPromoSubmissionsFromNeon();
      const format = req.query?.format;
      if (format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="promo-submissions.csv"');
        return res.status(200).send(submissionsToCsv(submissions));
      }
      return res.status(200).json({ count: submissions.length, submissions });
    } catch (err) {
      console.error('[Vercel API Error] GET /api/promo-submissions:', err);
      return res.status(500).json({ error: err.message || 'Failed to load promo submissions' });
    }
  }

  if (req.method === 'POST') {
    try {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      const submission = await insertPromoSubmissionToNeon(payload);
      return res.status(201).json({ ok: true, submission });
    } catch (err) {
      console.error('[Vercel API Error] POST /api/promo-submissions:', err);
      const status = err.message?.startsWith('Missing required') ? 400 : 500;
      return res.status(status).json({ error: err.message || 'Failed to save promo submission' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
