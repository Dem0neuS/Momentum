'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8');
const pwa = fs.readFileSync(path.join(root, 'src', 'lib', 'pwaUpdate.ts'), 'utf8');

test('Electron при старте снимает Service Worker и чистит Cache Storage', () => {
  assert.match(main, /clearDesktopCaches\(appUrl/);
  assert.match(main, /storages:\s*\['serviceworkers',\s*'cachestorage'\]/);
});

test('Electron не регистрирует Service Worker, регистрация остаётся только в PWA', () => {
  assert.match(pwa, /isDesktop \? null : registerSW/);
});
