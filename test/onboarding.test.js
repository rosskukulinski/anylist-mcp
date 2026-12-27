import { test, mock, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import AnyList from '../anylist-js/lib/index.js';

const dataDir = mkdtempSync(path.join(tmpdir(), 'anylist-onboarding-test-'));
process.env.DATA_DIR = dataDir;
process.env.SERVER_SECRET_KEY = '0'.repeat(64);

// db.js reads DATA_DIR at import time, so import after setting env.
const { createUser } = await import('../src/http/db.js');
const { default: onboarding } = await import('../src/http/onboarding.js');

let server;
before(async () => {
  createUser({ id: 'user1', email: 'user1@example.com' });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => { req.session = { userId: 'user1' }; next(); });
  app.use(onboarding);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
});
afterEach(() => mock.restoreAll());

function submit(defaultList) {
  return fetch(`http://127.0.0.1:${server.address().port}/setup`, {
    method: 'POST',
    redirect: 'manual',
    headers: { connection: 'close' },
    body: new URLSearchParams({ anylist_username: 'u@example.com', anylist_password: 'pw', default_list: defaultList }),
  });
}

for (const defaultList of ['Groceries', 'No Such List']) {
  test(`POST /setup closes its AnyList websocket (default list "${defaultList}")`, async () => {
    mock.method(AnyList.prototype, 'login', async () => {});
    mock.method(AnyList.prototype, 'getLists', async function () {
      this.lists = [{ name: 'Groceries' }];
    });
    const teardown = mock.method(AnyList.prototype, 'teardown', () => {});

    const response = await submit(defaultList);
    assert.equal(response.headers.get('location'), '/setup?saved=1');
    assert.equal(teardown.mock.callCount(), 1);
  });
}
