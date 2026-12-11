// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Credential-store tests.
 *
 * Every filesystem fixture here lives in an `fs.mkdtempSync` sandbox that is
 * removed in `afterEach`. No test may reference a real path — in particular
 * none may reference `vendor/private/`, which is gitignored, absent from this
 * worktree, and must not be assumed present in CI.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  basicAuthHeaderValue,
  loadCredentialStore,
  resolveCredentialsPath,
  preflightPartnerCsmsCredentials,
  assertSecureTransport,
  DEFAULT_CREDENTIALS_PATH,
} from './partner_csms_credentials.js';

const FIXTURE_SECRET = 's3cr3t-fixture';

describe('resolveCredentialsPath', () => {
  const original = process.env.PARTNER_CSMS_CREDENTIALS_FILE;

  afterEach(() => {
    if (original === undefined) delete process.env.PARTNER_CSMS_CREDENTIALS_FILE;
    else process.env.PARTNER_CSMS_CREDENTIALS_FILE = original;
  });

  it('honors PARTNER_CSMS_CREDENTIALS_FILE when set', () => {
    process.env.PARTNER_CSMS_CREDENTIALS_FILE = '/tmp/somewhere-else.json';
    expect(resolveCredentialsPath()).toBe('/tmp/somewhere-else.json');
  });

  it('falls back to the default path when the env var is unset', () => {
    delete process.env.PARTNER_CSMS_CREDENTIALS_FILE;
    expect(resolveCredentialsPath()).toBe(DEFAULT_CREDENTIALS_PATH);
    expect(DEFAULT_CREDENTIALS_PATH).toBe('vendor/private/csms-credentials.json');
  });

  it('falls back to the default path when the env var is an empty string', () => {
    process.env.PARTNER_CSMS_CREDENTIALS_FILE = '';
    expect(resolveCredentialsPath()).toBe(DEFAULT_CREDENTIALS_PATH);
  });
});

describe('loadCredentialStore', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'partner-csms-credentials-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(name: string, content: string): string {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, content, 'utf-8');
    return file;
  }

  /** Escape a filesystem path for use inside a RegExp. */
  function rx(value: string): RegExp {
    return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }

  it('returns the expected map on the happy path', () => {
    const file = write('ok.json', JSON.stringify({ 'CBID-A': FIXTURE_SECRET, 'CBID-B': 'other' }));
    expect(loadCredentialStore(file)).toEqual({ 'CBID-A': FIXTURE_SECRET, 'CBID-B': 'other' });
  });

  it('throws naming the path when the file is absent', () => {
    const missing = path.join(tmpDir, 'nope.json');
    expect(() => loadCredentialStore(missing)).toThrow(rx(missing));
  });

  it('throws naming the path when the content is not valid JSON', () => {
    const file = write('bad.json', '{not json');
    expect(() => loadCredentialStore(file)).toThrow(rx(file));
  });

  it('throws when the parsed root is an array', () => {
    const file = write('array.json', '[]');
    expect(() => loadCredentialStore(file)).toThrow(rx(file));
  });

  it('throws when the parsed root is a string, a number or null', () => {
    expect(() => loadCredentialStore(write('str.json', '"hello"'))).toThrow(/must be a flat JSON object/);
    expect(() => loadCredentialStore(write('num.json', '42'))).toThrow(/must be a flat JSON object/);
    expect(() => loadCredentialStore(write('null.json', 'null'))).toThrow(/must be a flat JSON object/);
  });

  it('throws when any value is not a non-empty string', () => {
    expect(() => loadCredentialStore(write('n.json', JSON.stringify({ 'CBID-A': 42 })))).toThrow(/CBID-A/);
    expect(() => loadCredentialStore(write('e.json', JSON.stringify({ 'CBID-A': '' })))).toThrow(/CBID-A/);
  });

  it('names the offending KEY and never the offending VALUE', () => {
    const leaky = 'this-value-must-never-appear-in-an-error';
    const file = write('leak.json', JSON.stringify({ 'CBID-LEAK': { nested: leaky } }));
    try {
      loadCredentialStore(file);
      throw new Error('expected loadCredentialStore to throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('CBID-LEAK');
      expect(message).not.toContain(leaky);
    }
  });

  it('is read-only: loading twice returns equal maps and does not touch the file', () => {
    const file = write('twice.json', JSON.stringify({ 'CBID-A': FIXTURE_SECRET }));
    const mtimeBefore = fs.statSync(file).mtimeMs;

    const first = loadCredentialStore(file);
    const second = loadCredentialStore(file);

    expect(first).toEqual(second);
    expect(fs.statSync(file).mtimeMs).toBe(mtimeBefore);
  });

  it('returns a frozen map a caller cannot mutate', () => {
    const file = write('frozen.json', JSON.stringify({ 'CBID-A': FIXTURE_SECRET }));
    const store = loadCredentialStore(file);
    expect(Object.isFrozen(store)).toBe(true);
  });
});

describe('basicAuthHeaderValue — the ONE base64 auth encoding site (ASVS V6)', () => {
  it('encodes identity:secret and prefixes the scheme token', () => {
    const value = basicAuthHeaderValue('CBID-X', FIXTURE_SECRET);
    expect(value.slice(0, 6)).toBe('Basic ');
    expect(Buffer.from(value.slice(6), 'base64').toString('utf-8')).toBe(`CBID-X:${FIXTURE_SECRET}`);
  });

  it('throws on an empty identity or an empty secret', () => {
    expect(() => basicAuthHeaderValue('', FIXTURE_SECRET)).toThrow(/identity/);
    expect(() => basicAuthHeaderValue('CBID-X', '')).toThrow(/secret/);
  });

  it('names the identity but never a secret in the thrown message', () => {
    try {
      basicAuthHeaderValue('CBID-X', '');
      throw new Error('expected a throw');
    } catch (err) {
      expect((err as Error).message).toContain('CBID-X');
      expect((err as Error).message).not.toContain(FIXTURE_SECRET);
    }
  });
});

/**
 * D-04 preflight (proposed by a Chief of Staff agent, ratified by the human
 * operator on 2026-09-23): a missing credential must abort the run rather than
 * produce an upgrade request a partner's production endpoint has to refuse.
 */
describe('preflightPartnerCsmsCredentials', () => {
  const STORE = Object.freeze({
    'CBID-ALPHA': 'alpha-fixture-secret',
    'CBID-BRAVO': 'bravo-fixture-secret',
    'CBID-CHARLIE': 'charlie-fixture-secret',
  });

  it('returns without throwing when every identity is covered', () => {
    expect(() =>
      preflightPartnerCsmsCredentials(['CBID-ALPHA', 'CBID-BRAVO', 'CBID-CHARLIE'], STORE),
    ).not.toThrow();
  });

  it('throws naming the one missing identity and the count 1', () => {
    try {
      preflightPartnerCsmsCredentials(['CBID-ALPHA', 'CBID-DELTA'], STORE);
      throw new Error('expected a throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('CBID-DELTA');
      expect(msg).toMatch(/\b1\b/);
    }
  });

  it('names every missing identity and the total count when several are missing', () => {
    try {
      preflightPartnerCsmsCredentials(
        ['CBID-ALPHA', 'CBID-DELTA', 'CBID-ECHO', 'CBID-FOXTROT'],
        STORE,
      );
      throw new Error('expected a throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('CBID-DELTA');
      expect(msg).toContain('CBID-ECHO');
      expect(msg).toContain('CBID-FOXTROT');
      expect(msg).toMatch(/\b3\b/);
    }
  });

  it('produces a diff-stable message: the same case shuffled yields a byte-identical message', () => {
    const forward = ['CBID-FOXTROT', 'CBID-DELTA', 'CBID-ECHO'];
    const shuffled = ['CBID-ECHO', 'CBID-FOXTROT', 'CBID-DELTA'];

    const capture = (identities: string[]): string => {
      try {
        preflightPartnerCsmsCredentials(identities, STORE);
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected a throw');
    };

    expect(capture(forward)).toBe(capture(shuffled));
  });

  it('counts a present-but-empty store value as missing', () => {
    // An identity mapped to "" would build a header whose decoded value ends in
    // a bare separator — exactly the request D-04 exists to keep off the wire.
    const holed = { ...STORE, 'CBID-BRAVO': '' };
    expect(() => preflightPartnerCsmsCredentials(['CBID-ALPHA', 'CBID-BRAVO'], holed)).toThrow(
      /CBID-BRAVO/,
    );
  });

  it('throws on an empty identity list rather than passing vacuously', () => {
    expect(() => preflightPartnerCsmsCredentials([], STORE)).toThrow(/no charge box identit/i);
  });

  it('never leaks a store value into the thrown message (T-43-DISC-11)', () => {
    try {
      preflightPartnerCsmsCredentials(['CBID-ALPHA', 'CBID-BRAVO', 'CBID-DELTA'], STORE);
      throw new Error('expected a throw');
    } catch (err) {
      const msg = (err as Error).message;
      for (const secret of Object.values(STORE)) {
        expect(msg).not.toContain(secret);
      }
    }
  });
});

/**
 * ASVS V9 (43-RESEARCH.md § Security Domain): a credential may not cross a
 * plaintext transport to anything but a local test double.
 */
describe('assertSecureTransport', () => {
  it('accepts a wss:// endpoint', () => {
    expect(() => assertSecureTransport('wss://example.invalid/path')).not.toThrow();
  });

  it('accepts plaintext ws:// only on loopback', () => {
    expect(() => assertSecureTransport('ws://127.0.0.1:9000')).not.toThrow();
    expect(() => assertSecureTransport('ws://localhost:9000/ocpp')).not.toThrow();
    expect(() => assertSecureTransport('ws://[::1]:9000')).not.toThrow();
  });

  it('throws naming the host for plaintext ws:// to a non-loopback endpoint', () => {
    try {
      assertSecureTransport('ws://example.invalid:9000');
      throw new Error('expected a throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('example.invalid');
      expect(msg).toContain('ws:');
    }
  });

  it('throws on a non-WebSocket scheme, naming it', () => {
    expect(() => assertSecureTransport('http://example.invalid')).toThrow(/http:/);
  });

  it('throws on a malformed URL, naming the value', () => {
    expect(() => assertSecureTransport('not a url')).toThrow(/not a url/);
  });

  it('does not auto-upgrade a plaintext scheme — it refuses', () => {
    // Silently rewriting ws:// to wss:// would run against an endpoint the
    // scenario never named. Refuse instead.
    expect(() => assertSecureTransport('ws://csms.example.invalid')).toThrow();
  });
});
