import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { GatewayKey } from '../../clients/gateway-admin/index.js';
import { resetEnvironmentsCache } from '../../config/environments.js';
import { resolveEdgeAlgorithm } from './edge-signing.js';
import { SDXP2PConsumerPattern } from './sdx-p2p-consumer.js';
import { SDXP2PProviderPattern } from './sdx-p2p-provider.js';
import { SDXServicePattern } from './sdx-service.js';
import { SDXServiceOpsPattern } from './sdx-service-ops.js';

const previous = process.env.ENVIRONMENTS_CONFIG_FILE;
const dir = mkdtempSync(join(tmpdir(), 'edge-signing-'));
before(() => {
  const file = join(dir, 'environments.json');
  writeFileSync(
    file,
    JSON.stringify({
      dev: {
        oauth_token_url: 'https://issuer.example/token',
        kong_admin_url: 'https://admin.example',
        public_url: 'https://sdx.example',
      },
    })
  );
  process.env.ENVIRONMENTS_CONFIG_FILE = file;
  resetEnvironmentsCache();
});
after(() => {
  if (previous === undefined) delete process.env.ENVIRONMENTS_CONFIG_FILE;
  else process.env.ENVIRONMENTS_CONFIG_FILE = previous;
  resetEnvironmentsCache();
  rmSync(dir, { recursive: true, force: true });
});

function runtime(name: string) {
  return {
    name,
    environment: 'dev',
    host: name + '.example',
    consumerEndpoint: 'https://consumer.example',
    sdxEndpoint: 'https://edge.example',
  };
}
function subsystem(name: string) {
  return {
    name,
    organization: { name },
    gateway: { id: 'subsystem-' + name },
    clientId: name,
    runtimeGroups: [runtime(name)],
  };
}
const service = {
  name: 'TEST.SERVICE.v1',
  environment: 'dev',
  subsystem: subsystem('provider'),
  upstreamUrl: 'https://upstream.example',
};
const member = {
  listServiceCatalog: async () => [service],
  getCatalogSubsystem: async () => subsystem('consumer'),
  getSubsystemClient: async (org: string) => subsystem(org),
  getOASService: async () => service,
  getOrganizationOASService: async () => service,
  listOrganizations: async () => [
    { name: 'host', member: { memberClass: 'BC', memberId: 'HOST' } },
  ],
  listRuntimeGroups: async () => [
    { ...runtime('override'), gatewayId: 'custom-edge' },
  ],
};

const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey;
const oldKey = { jwk: JSON.stringify(p256.export({ format: 'jwk' })) };
const newKey = {
  pem: { public_key: p384.export({ type: 'spki', format: 'pem' }).toString() },
};

for (const [Pattern, name, gateway] of [
  [SDXP2PConsumerPattern, 'override', 'custom-edge'],
  [SDXP2PProviderPattern, 'provider', 'sdx-rg-provider'],
  [SDXServicePattern, 'provider', 'sdx-rg-provider'],
  [SDXServiceOpsPattern, 'provider', 'sdx-rg-provider'],
] as const) {
  for (const [key, alg, hash] of [
    [oldKey, 'ES256', 'sha256'],
    [newKey, 'ES384', 'sha384'],
  ] as const) {
    test(`${Pattern.ID} selects ${alg} from the signing runtime`, async () => {
      const calls: unknown[][] = [];
      const admin = {
        getKeys: async (...args: unknown[]) => {
          calls.push(args);
          return { keys: [key], key_sets: [] };
        },
      };
      const pattern = new Pattern(member as never, undefined, admin as never);
      const p2p =
        Pattern === SDXP2PProviderPattern || Pattern === SDXP2PConsumerPattern;
      const inputs = {
        connId: '11',
        clientId: 'consumer',
        serviceId: service.name,
        environment: 'dev',
        upstreamUrl: service.upstreamUrl,
        clientRuntimeOverride: 'BC.HOST.override',
        upgrades: { sign: {}, ...(p2p ? { tokenExchange: {} } : {}) },
      } as never;
      const data = await pattern.inject(inputs);
      const plugins = pattern.eval(inputs, data as never)[0].plugins;
      assert.deepEqual(calls, [
        [
          gateway,
          'dev',
          `ns.${gateway}.key-${name}-dev`,
          `sdx.edge.${name}.dev`,
        ],
      ]);
      const config = (which: string) =>
        plugins.find((p: { name: string }) => p.name === which).config;
      assert.equal(config('trust-sign').alg, alg);
      assert.equal(config('trust-sign').hash_alg, hash);
      if (p2p) assert.equal(config('token-exchange').algorithm, alg);
    });
  }
}

function admin(...keys: GatewayKey[]) {
  return { getKeys: async () => ({ keys, key_sets: [] }) };
}
const rg = runtime('edge');
test('mixed rotation requires a matching selection regardless of publication order', async () => {
  for (const keys of [
    [oldKey, newKey],
    [newKey, oldKey],
  ]) {
    await assert.rejects(
      resolveEdgeAlgorithm(admin(...keys), rg, { sign: {} }),
      /Mixed curves/
    );
    for (const alg of ['ES256', 'ES384']) {
      assert.equal(
        await resolveEdgeAlgorithm(admin(...keys), rg, { sign: { alg } }),
        alg
      );
    }
  }
  await assert.rejects(
    resolveEdgeAlgorithm(admin(oldKey), rg, { sign: { alg: 'ES384' } }),
    /does not match/
  );
  await assert.rejects(
    resolveEdgeAlgorithm(admin(newKey), rg, {
      sign: { alg: 'ES384' },
      tokenExchange: { algorithm: 'ES256' },
    }),
    /same algorithm/
  );
});

test('exchange-only and same-curve rotation support nested object JWKs', async () => {
  const nested = {
    getKeys: async () => ({
      keys: [newKey],
      key_sets: [{ keys: [{ jwk: p384.export({ format: 'jwk' }) }] }],
    }),
  };
  assert.equal(
    await resolveEdgeAlgorithm(nested, rg, { tokenExchange: {} }),
    'ES384'
  );
});

test('only an empty keyset uses the legacy default', async () => {
  assert.equal(await resolveEdgeAlgorithm(admin(), rg, { sign: {} }), 'ES256');
  await assert.rejects(
    resolveEdgeAlgorithm(admin({ jwk: 'invalid' }), rg, { sign: {} }),
    /Unsupported/
  );
  await assert.rejects(
    resolveEdgeAlgorithm(
      {
        getKeys: async () => {
          throw new Error('offline');
        },
      },
      rg,
      { sign: {} }
    ),
    /offline/
  );
});

test('deletes and unrelated upgrades skip key lookup', async () => {
  assert.equal(
    await resolveEdgeAlgorithm(undefined, rg, { sign: {} }, 'delete'),
    undefined
  );
  assert.equal(await resolveEdgeAlgorithm(undefined, rg, {}), undefined);
});
