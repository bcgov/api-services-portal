import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  organizationKeySetName,
  requireOrganizationSigning,
} from './org-signing.js';

const member = { memberClass: 'MIN', memberId: 'CITZ' };
const runtime = { name: 'share0', environment: 'apsdev' };
const empty = { keys: [], key_sets: [] };
const certificate = new X509Certificate(
  readFileSync(new URL('./fixtures/org-signing.crt', import.meta.url), 'utf8')
);
const publicKeyPem = certificate.publicKey.export({
  type: 'spki',
  format: 'pem',
}) as string;
const publicJwk = certificate.publicKey.export({ format: 'jwk' });
const usablePemKey = {
  kid: 'urn:ca:bc:sdx:org:min.citz:apsdev:0',
  pem: { public_key: publicKeyPem },
};

test('builds the organization keyset name from member identity and environment', () => {
  assert.equal(
    organizationKeySetName(member, 'apsdev'),
    'sdx.org.min.citz.apsdev'
  );
});

test('queries only the organization key set in the selected environment', async () => {
  const queried: unknown[][] = [];
  const gateway = {
    getKeys: async (...args: unknown[]) => {
      queried.push(args);
      return { keys: [usablePemKey], key_sets: [] };
    },
  };
  await requireOrganizationSigning(gateway as any, member, runtime);
  assert.deepEqual(queried, [
    ['sdx-o-min-citz', 'apsdev', undefined, 'sdx.org.min.citz.apsdev'],
  ]);
});

test('rejects missing or unusable organization keys', async () => {
  const unusable = [
    empty,
    { ...empty, key_sets: [{ name: 'empty' }] },
    { ...empty, keys: [{ kid: 'missing-material' }] },
    { ...empty, keys: [{ pem: { public_key: publicKeyPem } }] },
    {
      ...empty,
      keys: [{ kid: 'malformed-pem', pem: { public_key: 'not a key' } }],
    },
    { ...empty, keys: [{ kid: 'malformed-jwk', jwk: 'not JSON' }] },
    {
      ...empty,
      key_sets: [{ keys: [{ id: 'missing-kid-and-material' }] }],
    },
  ];

  for (const result of unusable) {
    const gateway = { getKeys: async () => result };
    await assert.rejects(
      requireOrganizationSigning(gateway as any, member, runtime),
      /kid and valid PEM or JWK public key/
    );
  }
});

test('accepts usable PEM and nested JWK registrations', async () => {
  for (const result of [
    { keys: [usablePemKey], key_sets: [] },
    {
      keys: [],
      key_sets: [
        {
          name: 'sdx.org.min.citz.apsdev',
          keys: [
            {
              kid: 'urn:ca:bc:sdx:org:min.citz:apsdev:0',
              jwk: publicJwk,
            },
          ],
        },
      ],
    },
  ]) {
    const gateway = { getKeys: async () => result };
    await requireOrganizationSigning(gateway as any, member, runtime);
  }
});

test('rejects unavailable gateway admin or incomplete runtime scope', async () => {
  await assert.rejects(
    requireOrganizationSigning(undefined, member, runtime),
    /Cannot validate/
  );
  const gateway = {
    getKeys: async () => {
      assert.fail('must not query an incomplete scope');
    },
  };
  for (const field of ['name', 'environment']) {
    await assert.rejects(
      requireOrganizationSigning(gateway as any, member, {
        ...runtime,
        [field]: undefined,
      }),
      /Cannot validate/
    );
  }
});
