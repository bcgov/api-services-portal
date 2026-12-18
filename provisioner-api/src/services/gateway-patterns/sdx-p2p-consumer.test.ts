import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { resetEnvironmentsCache } from '../../config/environments.js';
import { SDXP2PConsumerPattern } from './sdx-p2p-consumer.js';

let environmentDirectory: string;
let previousEnvironmentPath: string | undefined;

before(() => {
  environmentDirectory = mkdtempSync(join(tmpdir(), 'sdx-consumer-pattern-'));
  const configPath = join(environmentDirectory, 'environments.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      dev: {
        oauth_token_url: 'https://issuer.example/token',
        kong_admin_url: 'http://kong-admin',
        public_url: 'https://sdx.example//',
      },
    })
  );
  previousEnvironmentPath = process.env.ENVIRONMENTS_CONFIG_FILE;
  process.env.ENVIRONMENTS_CONFIG_FILE = configPath;
  resetEnvironmentsCache();
});

after(() => {
  if (previousEnvironmentPath === undefined) {
    delete process.env.ENVIRONMENTS_CONFIG_FILE;
  } else {
    process.env.ENVIRONMENTS_CONFIG_FILE = previousEnvironmentPath;
  }
  resetEnvironmentsCache();
  rmSync(environmentDirectory, { recursive: true, force: true });
});

function evaluateConsumerPattern(
  upgrades: Record<string, unknown> = {},
  stripPath?: boolean
) {
  const pattern = new SDXP2PConsumerPattern({} as never);
  return pattern.eval(
    {
      connId: '11',
      clientId: 'TEST.CLIENT',
      serviceId: 'TEST.SERVICE.v1',
      stripPath,
      upgrades,
    } as never,
    {
      client: {
        clientId: 'TEST.CLIENT',
        gateway: { id: 'client-gateway' },
        member: { memberClass: 'MIN', memberId: 'CITZ' },
      },
      service: { name: 'TEST.SERVICE.v1' },
      serviceSubsystem: {},
      clientRuntimeGroup: {
        consumerEndpoint: 'https://pzgw.dev.example.test',
        name: 'client-runtime',
        environment: 'dev',
      },
      serviceRuntimeGroup: {
        host: 'share0.dev.example.test',
        sdxEndpoint: 'https://share0.dev.example.test',
      },
    } as never
  );
}

test('replaces caller-supplied identity headers with provisioned values', () => {
  const resources = evaluateConsumerPattern();
  const transformer = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'request-transformer'
  );

  assert.deepEqual(transformer.config.remove.headers, [
    'X-Client-Id',
    'X-SDX-Client-Subsystem-Id',
    'X-Service-Id',
  ]);
  assert.ok(
    transformer.config.add.headers.includes(
      'X-SDX-Client-Subsystem-Id:TEST.CLIENT'
    )
  );
  assert.ok(transformer.config.add.headers.includes('X-Client-Id:TEST.CLIENT'));
  assert.ok(
    transformer.config.add.headers.includes('X-Service-Id:TEST.SERVICE.v1')
  );
});

test('keeps the legacy client header as the consumer route selector', () => {
  const resources = evaluateConsumerPattern();

  assert.deepEqual(resources[0].routes[0].headers, {
    'X-Client-Id': ['TEST.CLIENT'],
  });
});

test('emits bearer-only JWT and verified-token scope-transfer settings', () => {
  const resources = evaluateConsumerPattern({
    token: {
      allowedAud: 'TEST.CLIENT',
      allowedIss: ['https://issuer.example'],
    },
    tokenExchange: {
      clientId: 'sdx-client',
      tokenEndpoint: 'https://issuer.example/token',
      scopes: ['configured.scope'],
      audience: 'TEST.PROVIDER',
      targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
    },
  });

  const jwtPlugin = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'jwt-keycloak'
  );
  assert.deepEqual(jwtPlugin.config.uri_param_names, []);

  const tokenExchangePlugin = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'token-exchange'
  );
  assert.equal(
    tokenExchangePlugin.config.scope_source,
    'verified_subject_token'
  );
  assert.deepEqual(tokenExchangePlugin.config.scopes, ['configured.scope']);
  assert.equal(
    tokenExchangePlugin.config.target_privacy_zone_scope,
    'urn:ca:bc:gov:provider'
  );
  assert.equal(tokenExchangePlugin.config.audience, 'TEST.PROVIDER');
  assert.equal(
    tokenExchangePlugin.config.token_endpoint,
    'https://issuer.example/token'
  );
  assert.equal('token_endpoints' in tokenExchangePlugin.config, false);
});

test('omits the deprecated audience from new token-exchange configurations', () => {
  const resources = evaluateConsumerPattern({
    token: {
      allowedAud: 'sdx-client',
      allowedIss: ['https://issuer.example'],
    },
    tokenExchange: {
      clientId: 'sdx-client',
      tokenEndpoint: 'https://issuer.example/token',
      scopes: [],
      targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
    },
  });

  const tokenExchangePlugin = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'token-exchange'
  );
  assert.equal('audience' in tokenExchangePlugin.config, false);
});

test('emits the trusted JWKS prefix required by the current plugin', () => {
  const resources = evaluateConsumerPattern({ verify: {} });
  const verifyPlugin = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'trust-verify-signature'
  );

  assert.deepEqual(verifyPlugin.config.allowed_jwks_uri_prefix, [
    'https://sdx.example/keysets/',
  ]);
});

test('preserves the SDX provider route prefix when stripPath is omitted', () => {
  const resources = evaluateConsumerPattern();
  assert.equal(resources[0].routes[0].strip_path, false);
});

test('honors an explicit stripPath override', () => {
  const resources = evaluateConsumerPattern({}, true);
  assert.equal(resources[0].routes[0].strip_path, true);
});

test('emits trust-kms configuration for the registered organization keyset', () => {
  const resources = evaluateConsumerPattern({ counterSign: {} });
  const counterSign = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'trust-kms'
  );

  assert.deepEqual(counterSign.config, {
    direction: 'request',
    operation: 'sign',
    signature_header_key: 'X-Edge-Token',
    signature_algorithm: 'ECDSA_SHA_512',
    backend: 'local',
    keyset_name: 'sdx.org.min.citz.dev',
  });
  assert.equal('key_id' in counterSign.config, false);
});

test('allows a legacy counter-sign connection to be deleted without organization signing', async () => {
  const api = {
    getCatalogSubsystem: async () => ({
      name: 'client-subsystem',
      organization: { name: 'Client Organization' },
    }),
    getSubsystemClient: async (organizationName: string) =>
      organizationName === 'Client Organization'
        ? {
            clientId: 'TEST.CLIENT',
            gateway: { id: 'client-gateway' },
            member: { memberClass: 'MIN', memberId: 'CITZ' },
            runtimeGroups: [
              {
                name: 'client-runtime',
                environment: 'dev',
                consumerEndpoint: 'https://pzgw.dev.example.test',
              },
            ],
          }
        : {
            runtimeGroups: [
              {
                name: 'service-runtime',
                environment: 'dev',
                sdxEndpoint: 'https://share0.dev.example.test',
              },
            ],
          },
    getOASService: async () => ({
      name: 'TEST.SERVICE.v1',
      environment: 'dev',
      subsystem: {
        name: 'service-subsystem',
        organization: { name: 'Service Organization' },
      },
    }),
    getOrganizationOASService: async () => ({ name: 'TEST.SERVICE.v1' }),
  };
  const pattern = new SDXP2PConsumerPattern(api as never);

  const data = await pattern.inject(
    {
      connId: '11',
      clientId: 'TEST.CLIENT',
      serviceId: 'TEST.SERVICE.v1',
      upgrades: { counterSign: {} },
    } as never,
    { action: 'delete' }
  );

  assert.equal(data.clientRuntimeGroup.name, 'client-runtime');
});

test('renders issuer mappings on consumer exchange routes without a legacy endpoint', () => {
  const endpoints = ['dev', 'test'].map((name) => ({
    issuer: `https://${name}.example/realm`,
    token_endpoint: `https://${name}.example/realm/token`,
  }));
  const resources = evaluateConsumerPattern({
    token: {
      allowedAud: 'p2p-client',
      allowedIss: endpoints.map((entry) => entry.issuer),
    },
    tokenExchange: {
      clientId: 'p2p-client',
      tokenEndpoints: endpoints,
      scopes: ['records.read'],
      targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
    },
  });
  const exchange = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'token-exchange'
  );
  const jwt = resources[0].plugins.find(
    (plugin: { name: string }) => plugin.name === 'jwt-keycloak'
  );
  assert.deepEqual(exchange.config.token_endpoints, endpoints);
  assert.equal('token_endpoint' in exchange.config, false);
  assert.deepEqual(
    jwt.config.allowed_iss,
    endpoints.map((entry) => entry.issuer)
  );
});

test('rejects ambiguous endpoint modes before generating a Kong plugin', () => {
  assert.throws(
    () =>
      evaluateConsumerPattern({
        tokenExchange: {
          clientId: 'p2p-client',
          tokenEndpoint: 'https://dev.example/token',
          tokenEndpoints: [
            {
              issuer: 'https://dev.example',
              token_endpoint: 'https://dev.example/token',
            },
          ],
          scopes: [],
          targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
        },
      }),
    /exactly one endpoint mode/
  );
});
