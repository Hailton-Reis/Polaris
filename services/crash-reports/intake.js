import { createHash } from 'node:crypto';

export const MAX_REPORT_BYTES = 128 * 1024;
const PER_ACCOUNT_LIMIT = 3;
const DAILY_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const hash = (value) => createHash('sha256').update(value).digest('hex');

export async function reserveReport(db, account, id, body, now) {
  const accountKey = hash(account);
  const reportKey = hash(`${accountKey}/${id.toLowerCase()}`);
  const digest = hash(body);
  const date = now.toISOString().slice(0, 10);
  const reports = db.collection('crash_reports');
  const quotas = db.collection('crash_report_quotas');
  const report = reports.doc(reportKey);
  const accountQuota = quotas.doc(`${date}-${accountKey}`);
  const dailyQuota = quotas.doc(date);

  return db.runTransaction(async (tx) => {
    const previous = (await tx.get(report)).data();
    if (previous) {
      return previous.digest === digest ? { key: previous.key } : { status: 409 };
    }

    const [accountCount, totalCount] = (await tx.getAll(accountQuota, dailyQuota))
      .map((snapshot) => snapshot.data()?.count ?? 0);
    if (accountCount >= PER_ACCOUNT_LIMIT || totalCount >= DAILY_LIMIT) {
      return { status: 429 };
    }

    const key = `polaris-crashes/${date}/${reportKey}.txt`;
    const quotaExpiration = new Date(now.getTime() + 3 * DAY_MS);
    tx.set(accountQuota, { count: accountCount + 1, expiresAt: quotaExpiration });
    tx.set(dailyQuota, { count: totalCount + 1, expiresAt: quotaExpiration });
    tx.create(report, { key, digest, expiresAt: new Date(now.getTime() + 30 * DAY_MS) });
    return { key };
  });
}

async function readReport(request) {
  const declaredLength = request.headers['content-length'];
  if (declaredLength && Number(declaredLength) > MAX_REPORT_BYTES) return { status: 413 };

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REPORT_BYTES) return { status: 413 };
    chunks.push(chunk);
  }
  if (size === 0) return { status: 400, error: 'empty_report' };

  const body = Buffer.concat(chunks, size);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { status: 400, error: 'invalid_text' };
  }
  return { body };
}

export function createIntake({ verify, reserve, store, clock = () => new Date(), logError }) {
  return async (request, response) => {
    function reply(status, error, headers) {
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers,
      });
      response.end(JSON.stringify(error ? { error } : { accepted: true }));
    }

    try {
      if (request.url !== '/v1/reports') return reply(404, 'not_found');
      if (request.method !== 'POST') return reply(405, 'method_not_allowed', { Allow: 'POST' });
      const bearer = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!bearer || bearer.length > 4096) return reply(401, 'google_sign_in_required');
      const identity = await verify(bearer);
      if (!identity) return reply(401, 'invalid_google_identity');
      if (!identity.allowed) return reply(403, 'account_not_allowed');

      const id = request.headers['idempotency-key'] ?? '';
      if (!UUID.test(id)) return reply(400, 'invalid_report_id');
      const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (type !== 'text/plain' || request.headers['content-encoding']) {
        return reply(415, 'plain_text_required');
      }

      const input = await readReport(request);
      if (input.status === 413) return reply(413, 'report_too_large', { Connection: 'close' });
      if (input.error) return reply(input.status, input.error);

      const now = clock();
      const reservation = await reserve(identity.subject, id, input.body, now);
      if (reservation.status === 409) return reply(409, 'report_id_already_used');
      if (reservation.status === 429) {
        const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
        const seconds = Math.max(1, Math.ceil((tomorrow - now.getTime()) / 1000));
        return reply(429, 'daily_limit_reached', { 'Retry-After': String(seconds) });
      }

      await store(reservation.key, input.body);
      return reply(202);
    } catch {
      // Keep provider details and submitted diagnostics out of application logs.
      logError?.();
      if (!response.destroyed && !response.writableEnded) reply(503, 'temporarily_unavailable');
    }
  };
}
