import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateAddress, normalizeUrl, assertSafeUrl, UrlGuardError } from '../src/guard.ts';

test('private and reserved addresses are recognised', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.5', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '224.0.0.1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '93.184.216.34']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('normalizeUrl rejects malformed or credential-bearing addresses', () => {
  assert.throws(() => normalizeUrl(''), /Enter a website address/);
  assert.throws(() => normalizeUrl('not a url'), /contains spaces/);
  assert.throws(() => normalizeUrl('https://'), /not a valid web address/);
  assert.throws(() => normalizeUrl('ftp://example.com'), /Only http/);
  assert.throws(() => normalizeUrl('https://user:pass@example.com'), /credentials/);
  assert.equal(normalizeUrl('example.com/path').href, 'https://example.com/path');
  assert.equal(normalizeUrl('localhost:3000').href, 'http://localhost:3000/');
});

test('assertSafeUrl blocks private hosts and literals unless asked otherwise', async () => {
  await assert.rejects(assertSafeUrl(new URL('http://169.254.169.254/latest/meta-data')), (e: unknown) => e instanceof UrlGuardError && e.code === 'private');
  await assert.rejects(assertSafeUrl(new URL('http://localhost:4000')), (e: unknown) => e instanceof UrlGuardError && e.code === 'private');
  await assert.rejects(assertSafeUrl(new URL('http://127.0.0.1:8080')), (e: unknown) => e instanceof UrlGuardError && e.code === 'private');
  await assert.rejects(assertSafeUrl(new URL('https://rawi-does-not-exist.invalid/')), (e: unknown) => e instanceof UrlGuardError && e.code === 'unreachable');
  await assertSafeUrl(new URL('http://127.0.0.1:8080'), { allowPrivate: true });
});
