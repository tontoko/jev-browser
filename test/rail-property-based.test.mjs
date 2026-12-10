import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { formatCompactSnapshot } from '../dist/compact.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import { evaluateSafetyPolicy, globToRegExp, matchesAllowedDomain } from '../dist/safety-policy.js';
import { pageFingerprint } from '../dist/trajectory.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function randomAlphaNum(rng, minLen, maxLen) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

describe('Polku-style deterministic property-based rails (PBT)', () => {
  test('PBT: SafetyPolicy blocks 200 randomized disallowed origins, payment paths, and destructive requests', () => {
    const rng = createRng(0x504f4c4b);
    const policy = {
      allowedOrigins: ['app.polku.dev', '*.preview.polku.dev'],
      blockedUrlPatterns: ['*checkout*', '*stripe.com*', '*/billing/*'],
      blockedRequests: [{ method: 'DELETE', urlPattern: '**/users/**' }],
    };
    const evilHosts = ['evil.com', 'polku.dev.attacker.io', 'app.polku.dev.evil.org', '127.0.0.1', 'checkout.stripe.com'];
    const schemes = ['http://', 'https://', 'HTTP://', 'HTTPS://', 'javascript:', 'file:///', 'data:text/html,'];

    for (let i = 0; i < 200; i += 1) {
      const scheme = pick(rng, schemes);
      const host = pick(rng, evilHosts);
      const slug = randomAlphaNum(rng, 3, 12);
      const url = scheme.startsWith('http') || scheme.startsWith('HTTP') ? `${scheme}${host}/${slug}` : `${scheme}${slug}`;
      const reason = evaluateSafetyPolicy(policy, { url, isNavigation: true });
      assert.ok(reason, `iteration ${i}: expected block for ${url}`);

      const deleteUrl = `https://app.polku.dev/api/users/${slug}?q=${randomAlphaNum(rng, 2, 6)}`;
      assert.ok(evaluateSafetyPolicy(policy, { url: deleteUrl, method: pick(rng, ['DELETE', 'delete', 'Delete']) }));
      assert.equal(evaluateSafetyPolicy(policy, { url: deleteUrl, method: 'GET' }), undefined);
    }
  });

  test('PBT: redactString removes secrets and is strictly idempotent over 200 randomized payloads', () => {
    const rng = createRng(0x52454441);
    const generators = [
      () => `Bearer ${randomAlphaNum(rng, 16, 40)}`,
      () => `sk-live-${randomAlphaNum(rng, 20, 36)}`,
      () => `ghp_${randomAlphaNum(rng, 24, 36)}`,
      () => `AKIA${randomAlphaNum(rng, 16, 16).toUpperCase()}`,
      () => `eyJ${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}`,
    ];

    for (let i = 0; i < 200; i += 1) {
      const secret = pick(rng, generators)();
      const prefix = randomAlphaNum(rng, 0, 16);
      const suffix = randomAlphaNum(rng, 0, 16);
      const payload = `${prefix} ${secret} ${suffix}`;
      const once = redactString(payload);
      const twice = redactString(once);
      assert.equal(once.includes(secret), false, `iteration ${i}: secret survived redaction`);
      assert.equal(twice, once, `iteration ${i}: redactString violated idempotency`);
    }
  });

  test('PBT: redactSecrets preserves benign structure, never mutates input, and removes nested secrets (150 cases)', () => {
    const rng = createRng(0x53454352);
    for (let i = 0; i < 150; i += 1) {
      const secret = `sk-test-${randomAlphaNum(rng, 20, 28)}`;
      const benign = `label-${randomAlphaNum(rng, 4, 12)}`;
      const count = Math.floor(rng() * 1000);
      const original = {
        meta: { count, active: i % 2 === 0, benign },
        items: [{ raw: `auth=${secret}`, safe: benign }],
      };
      const snapshotBefore = JSON.stringify(original);
      const redacted = redactSecrets(original);

      assert.equal(JSON.stringify(original), snapshotBefore, `iteration ${i}: input was mutated`);
      assert.equal(JSON.stringify(redacted).includes(secret), false, `iteration ${i}: nested secret leaked`);
      assert.deepEqual(redacted.meta, original.meta, `iteration ${i}: benign metadata altered`);
      assert.equal(redacted.items[0].safe, benign);
    }
  });

  test('PBT: globToRegExp escapes all regex metacharacters safely across 150 adversarial patterns', () => {
    const rng = createRng(0x474c4f42);
    const metaChars = ['.', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'];
    for (let i = 0; i < 150; i += 1) {
      const a = randomAlphaNum(rng, 2, 6);
      const b = randomAlphaNum(rng, 2, 6);
      const m = pick(rng, metaChars);
      const pattern = `*/${a}${m}${b}*`;
      const re = globToRegExp(pattern);
      assert.equal(re.test(`https://example.com/${a}${m}${b}/tail`), true, `iteration ${i}: literal ${m} must match`);
    }
  });

  test('PBT: formatCompactSnapshot and pageFingerprint are deterministic and respect bounds (100 randomized trees)', () => {
    const rng = createRng(0x434f4d50);
    const roles = ['button', 'link', 'textbox', 'checkbox', 'heading'];
    for (let i = 0; i < 100; i += 1) {
      const count = 1 + Math.floor(rng() * 25);
      const elements = Array.from({ length: count }, (_, idx) => ({
        ref: `e${idx + 1}`,
        role: pick(rng, roles),
        name: `${pick(rng, ['Submit', 'Cancel', 'Next', 'Search'])} ${randomAlphaNum(rng, 3, 14)}`,
        tag: 'button',
        disabled: rng() < 0.2,
        visible: true,
        interactive: true,
      }));
      const snapshot = {
        url: `https://app.polku.dev/step/${i}`,
        title: `Step ${i}`,
        truncated: false,
        elements,
        texts: elements.map(e => ({ role: 'text', text: e.name })),
      };

      const compactA = formatCompactSnapshot(snapshot);
      const compactB = formatCompactSnapshot(snapshot);
      assert.deepEqual(compactA, compactB, `iteration ${i}: formatCompactSnapshot must be deterministic`);

      const fpA = pageFingerprint(snapshot);
      const fpB = pageFingerprint(snapshot);
      assert.equal(fpA, fpB, `iteration ${i}: pageFingerprint must be deterministic`);
      assert.ok(typeof fpA === 'string' && fpA.length > 0);
    }
  });

  test('PBT: allowlist scheme/port/IPv6 rules enforce exact constraints across 150 randomized URLs', () => {
    const rng = createRng(0x55524c50);
    for (let i = 0; i < 150; i += 1) {
      const port = 1000 + Math.floor(rng() * 50000);
      const otherPort = port === 8443 ? 8444 : 8443;
      const slug = randomAlphaNum(rng, 2, 10);
      const rule = `https://app.example:${port}`;
      assert.equal(matchesAllowedDomain(`https://app.example:${port}/${slug}`, [rule]), true);
      assert.equal(matchesAllowedDomain(`http://app.example:${port}/${slug}`, [rule]), false);
      assert.equal(matchesAllowedDomain(`https://app.example:${otherPort}/${slug}`, [rule]), false);
      assert.equal(matchesAllowedDomain(`http://[::1]:${port}/${slug}`, [`[::1]:${port}`]), true);
      assert.equal(matchesAllowedDomain(`http://[::1]:${otherPort}/${slug}`, [`[::1]:${port}`]), false);
    }
  });

  test('PBT: multi-pass percent-encoding and path traversal never evade blockedUrlPatterns (150 cases)', () => {
    const rng = createRng(0x454e4344);
    const policy = { blockedUrlPatterns: ['**/account/delete**', '*checkout*'] };
    const encodeChar = (ch, rounds) => {
      let out = `%${ch.charCodeAt(0).toString(16)}`;
      for (let r = 1; r < rounds; r += 1) out = out.replace(/%/g, '%25');
      return out;
    };
    for (let i = 0; i < 150; i += 1) {
      const rounds = 1 + Math.floor(rng() * 8);
      const encodedCheckout = `https://app.example/${encodeChar('c', rounds)}heckout/${randomAlphaNum(rng, 2, 6)}`;
      assert.ok(evaluateSafetyPolicy(policy, { url: encodedCheckout }), `iteration ${i}: ${rounds}-pass encoded checkout must be blocked`);

      const junk = randomAlphaNum(rng, 2, 6);
      const traversal = pick(rng, [
        `https://app.example/account//delete/${junk}`,
        `https://app.example/account/./delete/${junk}`,
        `https://app.example/${junk}/../account/delete`,
        `https://app.example/account\\delete\\${junk}`,
      ]);
      assert.ok(evaluateSafetyPolicy(policy, { url: traversal }), `iteration ${i}: traversal ${traversal} must be blocked`);

      const overEncoded = `https://app.example/${encodeChar('c', 9 + Math.floor(rng() * 3))}heckout`;
      assert.ok(evaluateSafetyPolicy(policy, { url: overEncoded }), `iteration ${i}: over-encoded URL must fail closed`);
    }
  });

  test('PBT: subresource SSRF blocks randomized private/local/metadata hosts while allowing public hosts unless strict (150 cases)', () => {
    const rng = createRng(0x53535246);
    const policy = { allowedDomains: ['https://app.example'], safetyPolicy: { allowedOrigins: ['https://app.example'] } };
    const strictPolicy = { allowedDomains: ['https://app.example'], safetyPolicy: { allowedOrigins: ['https://app.example'], enforceSubresourceOrigins: true } };
    for (let i = 0; i < 150; i += 1) {
      const a = 1 + Math.floor(rng() * 250);
      const b = 1 + Math.floor(rng() * 250);
      const privateTarget = pick(rng, [
        `http://127.0.${a}.${b}/p`,
        `http://10.${a}.${b}.1/p`,
        `http://172.${16 + Math.floor(rng() * 16)}.${a}.${b}/p`,
        `http://192.168.${a}.${b}/p`,
        `http://169.254.${a}.${b}/latest/meta-data/`,
        `http://[::1]:${1000 + a}/p`,
        `http://[fd${a.toString(16).padStart(2, '0')}::1]/p`,
        `http://metadata.google.internal/${randomAlphaNum(rng, 2, 6)}`,
      ]);
      assert.ok(policyDenies(policy, { url: privateTarget, method: 'GET', isNavigation: false }), `iteration ${i}: must block private subresource ${privateTarget}`);

      const publicCdn = `https://cdn-${randomAlphaNum(rng, 3, 6).toLowerCase()}.example.net/${randomAlphaNum(rng, 3, 8)}.js`;
      assert.equal(policyDenies(policy, { url: publicCdn, method: 'GET', isNavigation: false }), undefined);
      assert.ok(policyDenies(strictPolicy, { url: publicCdn, method: 'GET', isNavigation: false }));
    }
  });
});
