import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createIntake, MAX_REPORT_BYTES, reserveReport } from './intake.js';

function memoryFirestore() {
  const documents = new Map();
  const snapshot = (key) => ({ data: () => documents.get(key) });
  return {
    collection: (name) => ({ doc: (key) => `${name}/${key}` }),
    runTransaction: (transaction) => transaction({
      get: async (key) => snapshot(key),
      getAll: async (...keys) => keys.map(snapshot),
      set: (key, value) => documents.set(key, value),
      create(key, value) {
        assert.equal(documents.has(key), false);
        documents.set(key, value);
      },
    }),
  };
}

const today = new Date('2026-12-02T23:59:00Z');
const report = Buffer.from('Polaris beta\njava.lang.IllegalStateException\n');

test('same report can be retried after quota and across midnight without reserving twice', async () => {
  const db = memoryFirestore();
  const id = randomUUID();
  const first = await reserveReport(db, 'tester', id, report, today);
  for (let i = 0; i < 2; i++) await reserveReport(db, 'tester', randomUUID(), report, today);
  assert.deepEqual(await reserveReport(db, 'tester', randomUUID(), report, today), { status: 429 });
  assert.deepEqual(await reserveReport(db, 'tester', id, report, today), first);
  const tomorrow = new Date('2026-12-03T00:00:00Z');
  assert.deepEqual(await reserveReport(db, 'tester', id, report, tomorrow), first);
  assert.deepEqual(await reserveReport(db, 'tester', id, Buffer.from('changed'), tomorrow), { status: 409 });
  assert.ok((await reserveReport(db, 'tester', randomUUID(), report, tomorrow)).key);
});

test('total daily quota applies across distinct accounts', async () => {
  const db = memoryFirestore();
  for (let i = 0; i < 100; i++) {
    assert.ok((await reserveReport(db, `tester-${i}`, randomUUID(), report, today)).key);
  }
  assert.deepEqual(await reserveReport(db, 'another tester', randomUUID(), report, today), { status: 429 });
});

async function exercise(t, dependencies = {}) {
  const stores = [];
  const server = createServer(createIntake({
    verify: async (token) => token === 'invalid' ? null : { subject: 'account', allowed: token === 'beta' },
    reserve: async () => ({ key: 'report' }),
    store: async (key, body) => stores.push({ key, body }),
    clock: () => today,
    ...dependencies,
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/v1/reports`;
  const headers = {
    authorization: 'Bearer beta',
    'idempotency-key': randomUUID(),
    'content-type': 'text/plain; charset=utf-8',
  };
  const post = (overrides, body = report) =>
    fetch(url, { method: 'POST', body, headers: { ...headers, ...overrides } });
  return { stores, post, url, headers };
}

test('only authenticated beta accounts can send a report', async (t) => {
  const { stores, post } = await exercise(t);
  assert.equal((await post({ authorization: '' })).status, 401);
  assert.equal((await post({ authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await post({ authorization: 'Bearer outsider' })).status, 403);
  assert.equal((await post()).status, 202);
  assert.equal((await post({ 'idempotency-key': '19419cdf-4318-8d9b-8d4b-70000f523006' })).status, 202);
  assert.deepEqual(stores, [{ key: 'report', body: report }, { key: 'report', body: report }]);
});

test('rejects malformed and oversized reports before storage', async (t) => {
  const { stores, post, url, headers } = await exercise(t);
  assert.equal((await post({ 'idempotency-key': 'invalid' })).status, 400);
  assert.equal((await post({ 'content-type': 'application/zip' })).status, 415);
  assert.equal((await post({ 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await post({}, Buffer.from([255]))).status, 400);
  assert.equal((await post({}, Buffer.alloc(MAX_REPORT_BYTES + 1))).status, 413);
  const streaming = await new Promise((resolve, reject) => {
    const upload = request(url, { method: 'POST', headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    upload.on('error', reject);
    upload.write(Buffer.alloc(MAX_REPORT_BYTES));
    upload.end(Buffer.from('x'));
  });
  assert.equal(streaming, 413);
  assert.equal(stores.length, 0);
});

test('quota returns the time until the UTC reset', async (t) => {
  const { post } = await exercise(t, { reserve: async () => ({ status: 429 }) });
  const response = await post();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
});

test('a storage failure returns a retryable response', async (t) => {
  const { post } = await exercise(t, { store: async () => { throw new Error('private provider details'); } });
  const response = await post();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'temporarily_unavailable' });
});
