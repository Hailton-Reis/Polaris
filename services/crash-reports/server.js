import { createServer } from 'node:http';
import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { createIntake, reserveReport } from './intake.js';

const audience = process.env.GOOGLE_WEB_CLIENT_ID;
const bucketName = process.env.CRASH_REPORTS_BUCKET;
const allowedEmails = new Set(
  (process.env.CRASH_REPORTS_ALLOWED_EMAILS ?? '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean),
);
if (!audience || !bucketName || allowedEmails.size === 0) {
  throw new Error('Set GOOGLE_WEB_CLIENT_ID, CRASH_REPORTS_BUCKET and CRASH_REPORTS_ALLOWED_EMAILS.');
}

const google = new OAuth2Client();
const db = new Firestore();
const storage = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] });

const intake = createIntake({
  async verify(token) {
    try {
      const { sub, email, email_verified: verified, hd: workspaceDomain } =
        (await google.verifyIdToken({ idToken: token, audience })).getPayload() ?? {};
      const address = email?.toLowerCase();
      if (!sub || verified !== true || !address) return null;
      // Google is authoritative for Gmail and managed Workspace addresses.
      const managedAddress = address.endsWith('@gmail.com') || Boolean(workspaceDomain);
      return { subject: sub, allowed: managedAddress && allowedEmails.has(address) };
    } catch {
      return null;
    }
  },
  reserve: (account, id, body, now) => reserveReport(db, account, id, body, now),
  async store(key, body) {
    const url = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucketName)}/o`);
    url.search = new URLSearchParams({ uploadType: 'media', name: key, ifGenerationMatch: '0' }).toString();
    try {
      await storage.request({
        url: url.href,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        data: body,
        timeout: 10_000,
      });
    } catch (error) {
      if (error.response?.status !== 412) throw error;
      // The reservation has already bound this object key to the same report contents.
    }
  },
  logError: () => console.error('Crash report delivery failed'),
});

createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, intake)
  .listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
