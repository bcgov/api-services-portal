import { edgeTokenExchangePluginConfig } from '../../gateway-patterns/utils.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  ServiceCatalogEntry,
  SubsystemEntry,
} from '../../../clients/sdx-member/index.js';
import {
  resetEnvironmentsCache,
  type EnvironmentConfig,
} from '../../../config/environments.js';
import type { PolicyRequesterDetails } from '../types.js';
import { PolicyService } from '../../policy-service.js';
import { SDXPolicy } from './index.js';
import {
  buildR1SecurityConfig,
  enforceR1SecurityConfig,
  managedApplicationScopesForEnvironment,
} from './security-config.js';

const environment: EnvironmentConfig = {
  client_id: 'control-plane-client',
  oauth_token_url: 'https://control.example/realms/aps/token',
  kong_admin_url: 'http://kong-admin',
  client_runtime_override: 'MIN.CITZ.pzgw',
  sdx_token_exchange_client_id: 'sdx-edge-exchange',
  sdx_token_exchange_token_url:
    'https://ISSUER.EXAMPLE:443/realms/standard/protocol/openid-connect/token/',
  sdx_trusted_issuers: [
    'https://issuer.example/realms/standard/',
    'https://ISSUER.EXAMPLE:443/realms/standard',
  ],
};

const providerSubsystem: SubsystemEntry = {
  name: 'PROVIDER',
  clientId: 'MIN.PROVIDER.API',
  privacyZone: 'urn:ca:bc:gov:provider',
  integrationClientIds: [],
};

const service: ServiceCatalogEntry = {
  name: 'DEV.MIN.PROVIDER.SERVICE.v1',
  title: 'Provider service',
  version: '1',
  description: 'A provider service',
  environment: 'dev',
  operations: [],
  subsystem: providerSubsystem,
};

const requesterDetails: PolicyRequesterDetails = {
  submissionId: 'submission-1',
  requester: { name: 'Requester' },
  scopes: ['service:read', 'service:read'],
  client: {
    integrationId: 'integration-1',
    clientId: 'application-client',
    privacyZone: 'urn:ca:bc:gov:consumer',
  },
  service: {
    clientId: 'MIN.PROVIDER.API',
    privacyZone: 'urn:ca:bc:gov:provider',
  },
};

const managedApplicationScopes = [
  'service:write',
  'service:read',
  'service:read',
];
const normalizedManagedApplicationScopes = ['service:read', 'service:write'];

test('builds canonical R1 security settings from trusted sources', () => {
  assert.deepEqual(
    buildR1SecurityConfig({
      managedApplicationScopes,
      environment: 'dev',
      environmentConfig: environment,
      service,
      requesterDetails,
    }),
    {
      clientRuntimeOverride: 'MIN.CITZ.pzgw',
      consumer: {
        token: {
          allowedAud: 'sdx-edge-exchange',
          allowedIss: ['https://issuer.example/realms/standard'],
          consumerMatch: true,
          consumerMatchClaim: 'azp',
          consumerMatchClaimCustomId: true,
          consumerMatchIgnoreNotFound: false,
        },
        acl: {},
        tokenExchange: {
          clientId: 'sdx-edge-exchange',
          tokenEndpoint:
            'https://issuer.example/realms/standard/protocol/openid-connect/token',
          scopes: normalizedManagedApplicationScopes,
          targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
        },
      },
      provider: {
        token: {
          allowedAud: 'sdx-edge-exchange',
          allowedIss: ['https://issuer.example/realms/standard'],
          consumerMatch: false,
        },
      },
    }
  );
});

test('fails closed when the managed application scope catalog is missing or empty', () => {
  for (const scopes of [undefined, []]) {
    assert.throws(
      () =>
        buildR1SecurityConfig({
          managedApplicationScopes: scopes,
          environment: 'dev',
          environmentConfig: environment,
          service,
          requesterDetails,
        }),
      /catalog\.scopes/
    );
  }
});

test('selects only scopes managed in the connection environment', () => {
  assert.deepEqual(
    managedApplicationScopesForEnvironment(
      [
        {
          name: ' service:read ',
          services: [{ name: 'dev-service', environment: 'dev' }],
        },
        {
          name: 'service:read',
          services: [{ name: 'dev-service', environment: 'dev' }],
        },
        {
          name: 'service:prod',
          services: [{ name: 'prod-service', environment: 'prod' }],
        },
      ],
      'dev'
    ),
    ['service:read']
  );
});

test('uses the exchange client as the required incoming subject-token audience', () => {
  const result = buildR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
  });

  assert.equal(result.consumer.token.allowedAud, 'sdx-edge-exchange');
  assert.notEqual(
    result.consumer.token.allowedAud,
    requesterDetails.client?.clientId
  );
  assert.notEqual(
    result.consumer.token.allowedAud,
    service.subsystem?.clientId
  );
});

test('R1 preflight requires the explicit client, endpoint, and trusted issuers', () => {
  assert.throws(
    () =>
      new PolicyService().preflightConnectionRequest('SDX.R1.00', {
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: {
          oauth_token_url: 'https://issuer.example/token',
          kong_admin_url: 'http://kong-admin',
        },
        service,
        requesterDetails,
      }),
    (error: Error & { details?: { missing?: string[] } }) => {
      assert.match(error.message, /SDX\.R1\.00 security configuration/);
      assert.deepEqual(error.details?.missing, [
        'client_runtime_override',
        'sdx_token_exchange_client_id',
        'sdx_token_exchange_token_url',
        'sdx_trusted_issuers',
      ]);
      return true;
    }
  );
});

test('requires an explicit exchange endpoint even when control-plane OAuth uses a trusted issuer', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: {
          ...environment,
          oauth_token_url:
            'https://issuer.example/realms/standard/protocol/openid-connect/token',
          sdx_token_exchange_token_url: undefined,
        },
        service,
        requesterDetails,
      }),
    /missing: sdx_token_exchange_token_url/
  );
});

test('canonicalizes issuer and endpoint host case, default ports, and trailing slashes', () => {
  const result = buildR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
  });

  assert.deepEqual(result.consumer.token.allowedIss, [
    'https://issuer.example/realms/standard',
  ]);
  assert.equal(
    result.consumer.tokenExchange.tokenEndpoint,
    'https://issuer.example/realms/standard/protocol/openid-connect/token'
  );
});

test('rejects blank trusted issuer entries', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: {
          ...environment,
          sdx_trusted_issuers: ['https://issuer.example/realms/standard', ' '],
        },
        service,
        requesterDetails,
      }),
    /blank value in sdx_trusted_issuers/
  );
});

test('rejects an explicit exchange endpoint outside the trusted issuers', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: {
          ...environment,
          sdx_token_exchange_token_url:
            'https://untrusted.example/realms/standard/protocol/openid-connect/token',
        },
        service,
        requesterDetails,
      }),
    /token endpoint is outside sdx_trusted_issuers/
  );
});

test('rejects an invalid exchange endpoint URL', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: {
          ...environment,
          sdx_token_exchange_token_url: 'not-a-url',
        },
        service,
        requesterDetails,
      }),
    /invalid URL in sdx_token_exchange_token_url/
  );
});

test('rejects requester service identity that contradicts the catalog', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails: {
          ...requesterDetails,
          service: {
            ...requesterDetails.service,
            clientId: 'ADOPTER.OVERRIDE',
          },
        },
      }),
    /does not match authoritative provider/
  );
});

test('rejects a provider privacy zone missing from the authoritative catalog', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service: {
          ...service,
          subsystem: { ...providerSubsystem, privacyZone: undefined },
        },
        requesterDetails,
      }),
    /provider subsystem privacy-zone scope/
  );
});

test('rejects a missing or contradictory requester service privacy zone', () => {
  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails: {
          ...requesterDetails,
          service: { ...requesterDetails.service, privacyZone: undefined },
        },
      }),
    /requesterDetails.service.privacyZone is required/
  );

  assert.throws(
    () =>
      buildR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails: {
          ...requesterDetails,
          service: {
            ...requesterDetails.service,
            privacyZone: 'urn:ca:bc:gov:caller-override',
          },
        },
      }),
    /privacyZone.*does not match authoritative provider/
  );
});

test('R1 defaults include the canonical managed security settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aps-4995-'));
  const configPath = join(directory, 'environments.json');
  const previousPath = process.env.ENVIRONMENTS_CONFIG_FILE;
  writeFileSync(configPath, JSON.stringify({ dev: environment }));
  process.env.ENVIRONMENTS_CONFIG_FILE = configPath;
  resetEnvironmentsCache();

  try {
    const defaults = SDXPolicy.defaults(
      {
        name: 'CONSUMER',
        clientId: 'MIN.CONSUMER.APP',
        integrationClientIds: [],
      },
      service,
      requesterDetails,
      managedApplicationScopes
    );
    const consumer = (
      defaults.clientResources as {
        gatewayPatterns: Record<string, { upgrades?: Record<string, unknown> }>;
      }
    ).gatewayPatterns['sdx-p2p-consumer.r1'];
    const provider = (
      defaults.serviceResources as {
        gatewayPatterns: Record<string, { upgrades?: Record<string, unknown> }>;
      }
    ).gatewayPatterns['sdx-p2p-provider.r1'];

    assert.deepEqual(Object.keys(consumer.upgrades || {}).sort(), [
      'acl',
      'sign',
      'token',
      'tokenExchange',
      'verify',
    ]);
    assert.deepEqual(consumer.upgrades?.tokenExchange, {
      clientId: 'sdx-edge-exchange',
      tokenEndpoint:
        'https://issuer.example/realms/standard/protocol/openid-connect/token',
      scopes: normalizedManagedApplicationScopes,
      targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
    });
    assert.deepEqual(provider.upgrades?.token, {
      allowedAud: 'sdx-edge-exchange',
      allowedIss: ['https://issuer.example/realms/standard'],
      consumerMatch: false,
    });
    assert.equal('tokenExchange' in (provider.upgrades || {}), false);
  } finally {
    if (previousPath === undefined) {
      delete process.env.ENVIRONMENTS_CONFIG_FILE;
    } else {
      process.env.ENVIRONMENTS_CONFIG_FILE = previousPath;
    }
    resetEnvironmentsCache();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('expands legacy R1 resource snapshots with managed settings', () => {
  const result = enforceR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': {
          upgrades: { sign: {}, verify: {}, counterSign: {} },
        },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: {
        'sdx-p2p-provider.r1': {
          upgrades: { mtlsAuth: {}, mtlsAcl: {} },
        },
      },
    },
  });
  const consumer = (
    result.clientResources.gatewayPatterns as Record<
      string,
      { upgrades: Record<string, unknown> }
    >
  )['sdx-p2p-consumer.r1'];
  const provider = (
    result.serviceResources.gatewayPatterns as Record<
      string,
      { upgrades: Record<string, unknown> }
    >
  )['sdx-p2p-provider.r1'];

  assert.deepEqual(consumer.upgrades.token, {
    allowedAud: 'sdx-edge-exchange',
    allowedIss: ['https://issuer.example/realms/standard'],
    consumerMatch: true,
    consumerMatchClaim: 'azp',
    consumerMatchClaimCustomId: true,
    consumerMatchIgnoreNotFound: false,
  });
  assert.deepEqual(consumer.upgrades.acl, {});
  assert.deepEqual(consumer.upgrades.tokenExchange, {
    clientId: 'sdx-edge-exchange',
    tokenEndpoint:
      'https://issuer.example/realms/standard/protocol/openid-connect/token',
    scopes: normalizedManagedApplicationScopes,
    targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
  });
  assert.deepEqual(provider.upgrades.token, {
    allowedAud: 'sdx-edge-exchange',
    allowedIss: ['https://issuer.example/realms/standard'],
    consumerMatch: false,
  });
});

test('preserves a legacy configured audience while upgrading provider validation', () => {
  const result = enforceR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': {
          upgrades: {
            token: {
              allowedAud: 'sdx-edge-exchange',
              allowedIss: ['https://issuer.example/realms/standard'],
              consumerMatch: true,
              consumerMatchClaim: 'azp',
              consumerMatchClaimCustomId: true,
              consumerMatchIgnoreNotFound: false,
            },
            acl: {},
            tokenExchange: {
              clientId: 'sdx-edge-exchange',
              tokenEndpoint:
                'https://issuer.example/realms/standard/protocol/openid-connect/token',
              scopes: [],
              audience: 'legacy-provider-audience',
              targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
            },
          },
        },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: {
        'sdx-p2p-provider.r1': {
          upgrades: {
            token: {
              allowedAud: 'MIN.PROVIDER.API',
              allowedIss: ['https://issuer.example/realms/standard'],
              consumerMatch: false,
            },
          },
        },
      },
    },
  });

  const consumer = (
    result.clientResources.gatewayPatterns as Record<
      string,
      { upgrades: Record<string, unknown> }
    >
  )['sdx-p2p-consumer.r1'];
  const provider = (
    result.serviceResources.gatewayPatterns as Record<
      string,
      { upgrades: Record<string, unknown> }
    >
  )['sdx-p2p-provider.r1'];

  assert.deepEqual(consumer.upgrades.tokenExchange, {
    clientId: 'sdx-edge-exchange',
    tokenEndpoint:
      'https://issuer.example/realms/standard/protocol/openid-connect/token',
    scopes: normalizedManagedApplicationScopes,
    targetPrivacyZoneScope: 'urn:ca:bc:gov:provider',
    audience: 'legacy-provider-audience',
  });
  assert.deepEqual(provider.upgrades.token, {
    allowedAud: 'sdx-edge-exchange',
    allowedIss: ['https://issuer.example/realms/standard'],
    consumerMatch: false,
  });
});

test('refreshes a stored token-exchange allowlist when the scope catalog changes', () => {
  const stored = enforceR1SecurityConfig({
    managedApplicationScopes: ['service:read'],
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': { upgrades: {} },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: { 'sdx-p2p-provider.r1': { upgrades: {} } },
    },
  });

  const refreshed = enforceR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    ...stored,
  });

  assert.deepEqual(
    (
      refreshed.clientResources.gatewayPatterns as Record<
        string,
        { upgrades: { tokenExchange: { scopes: string[] } } }
      >
    )['sdx-p2p-consumer.r1'].upgrades.tokenExchange.scopes,
    normalizedManagedApplicationScopes
  );
});

test('rejects caller-controlled R1 managed security settings', () => {
  assert.throws(
    () =>
      enforceR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails,
        clientResources: {
          gatewayPatterns: {
            'sdx-p2p-consumer.r1': {
              upgrades: { token: { consumerMatch: false } },
            },
            'sdx-p2p-consumer-access.r1': {},
          },
        },
        serviceResources: {
          gatewayPatterns: {
            'sdx-p2p-provider.r1': { upgrades: {} },
          },
        },
      }),
    /conflicts with the authoritative R1 security configuration/
  );

  assert.throws(
    () =>
      enforceR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails,
        clientResources: {
          gatewayPatterns: {
            'sdx-p2p-consumer.r1': {
              upgrades: {
                tokenExchange: {
                  clientId: 'sdx-edge-exchange',
                  tokenEndpoint:
                    'https://issuer.example/realms/standard/protocol/openid-connect/token',
                  scopes: normalizedManagedApplicationScopes,
                  audience: 'MIN.PROVIDER.API',
                  targetPrivacyZoneScope: 'urn:ca:bc:gov:caller-override',
                },
              },
            },
            'sdx-p2p-consumer-access.r1': {},
          },
        },
        serviceResources: {
          gatewayPatterns: {
            'sdx-p2p-provider.r1': { upgrades: {} },
          },
        },
      }),
    /tokenExchange.*conflicts with the authoritative/
  );

  assert.throws(
    () =>
      enforceR1SecurityConfig({
        managedApplicationScopes,
        environment: 'dev',
        environmentConfig: environment,
        service,
        requesterDetails,
        clientResources: {
          gatewayPatterns: {
            'sdx-p2p-consumer.r1': { upgrades: {} },
            'sdx-p2p-consumer-access.r1': {
              integrationClientId: 'caller-override',
            },
          },
        },
        serviceResources: {
          gatewayPatterns: {
            'sdx-p2p-provider.r1': { upgrades: {} },
          },
        },
      }),
    /integrationClientId.*is not allowed/
  );
});

test('Cedar requires the canonical managed R1 security shape', () => {
  const resources = enforceR1SecurityConfig({
    managedApplicationScopes,
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': { upgrades: {} },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: {
        'sdx-p2p-provider.r1': { upgrades: {} },
      },
    },
  });
  const context = {
    clientId: 'consumer-subsystem',
    serviceId: service.name,
    environment: 'dev',
    isApproved: true,
    policyVersion: 'SDX.R1.00',
    requesterDetails,
    ...resources,
    combinedScopes: requesterDetails.scopes,
    action: 'preview',
    globals: {
      managedApplicationScopes: normalizedManagedApplicationScopes,
      environment: {
        client_id: 'control-plane-client',
        oauth_token_url: environment.oauth_token_url,
        kong_admin_url: environment.kong_admin_url,
        gwa_api_url: 'https://gwa.example',
        operator_edge_url: 'https://operator.example',
        ca_token_url: 'https://ca.example',
        public_url: 'https://sdx.example',
        client_runtime_override: 'MIN.CITZ.pzgw',
        sdx_token_exchange_client_id: environment.sdx_token_exchange_client_id,
        sdx_token_exchange_token_url: environment.sdx_token_exchange_token_url,
        sdx_trusted_issuers: environment.sdx_trusted_issuers,
      },
    },
  };
  const policy = new PolicyService();

  const allowed = policy.validateConnectionRequest('SDX.R1.00', context);
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));

  const legacyAudience = structuredClone(context);
  (
    legacyAudience.clientResources.gatewayPatterns['sdx-p2p-consumer.r1']
      .upgrades.tokenExchange as { audience?: string }
  ).audience = 'legacy-provider-audience';
  const legacyAllowed = policy.validateConnectionRequest(
    'SDX.R1.00',
    legacyAudience
  );
  assert.equal(legacyAllowed.allowed, true, JSON.stringify(legacyAllowed));

  const invalid = structuredClone(context);
  (
    invalid.clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
      .token as { consumerMatch: boolean }
  ).consumerMatch = false;
  assert.equal(
    policy.validateConnectionRequest('SDX.R1.00', invalid).allowed,
    false
  );

  const emptyAllowlist = structuredClone(context);
  emptyAllowlist.clientResources.gatewayPatterns[
    'sdx-p2p-consumer.r1'
  ].upgrades.tokenExchange.scopes = [];
  assert.equal(
    policy.validateConnectionRequest('SDX.R1.00', emptyAllowlist).allowed,
    false
  );

  const mismatchedAllowlist = structuredClone(context);
  mismatchedAllowlist.clientResources.gatewayPatterns[
    'sdx-p2p-consumer.r1'
  ].upgrades.tokenExchange.scopes = ['caller:override'];
  assert.equal(
    policy.validateConnectionRequest('SDX.R1.00', mismatchedAllowlist).allowed,
    false
  );

  const invalidTargetScope = structuredClone(context);
  (
    invalidTargetScope.clientResources.gatewayPatterns['sdx-p2p-consumer.r1']
      .upgrades.tokenExchange as { targetPrivacyZoneScope: string }
  ).targetPrivacyZoneScope = 'urn:ca:bc:gov:caller-override';
  assert.equal(
    policy.validateConnectionRequest('SDX.R1.00', invalidTargetScope).allowed,
    false
  );
});

test('R0 resource enforcement remains a no-op', () => {
  const resources = {
    clientResources: { gatewayPatterns: { legacy: {} } },
    serviceResources: { gatewayPatterns: {} },
  };

  assert.equal(
    new PolicyService().enforceConnectionResources(
      'SDX.R0.00',
      {
        environment: 'dev',
        environmentConfig: undefined,
        service,
        requesterDetails: undefined,
      },
      resources
    ),
    resources
  );
});

test('R0 preflight remains a no-op', () => {
  assert.doesNotThrow(() =>
    new PolicyService().preflightConnectionRequest('SDX.R0.00', {
      environment: 'dev',
      environmentConfig: undefined,
      service,
      requesterDetails: undefined,
    })
  );
});

test('R1 defaults share the environment runtime and reject either side overriding it', () => {
  const input = {
    environment: 'dev',
    environmentConfig: environment,
    service,
    requesterDetails,
    managedApplicationScopes,
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': { upgrades: {} },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: { 'sdx-p2p-provider.r1': { upgrades: {} } },
    },
  };
  const resources = enforceR1SecurityConfig(input);
  for (const [side, pattern] of [
    ['clientResources', 'sdx-p2p-consumer.r1'],
    ['serviceResources', 'sdx-p2p-provider.r1'],
  ] as const) {
    const patterns = resources[side].gatewayPatterns as Record<string, any>;
    assert.equal(patterns[pattern].clientRuntimeOverride, 'MIN.CITZ.pzgw');
    const invalid = structuredClone(input) as any;
    invalid[side].gatewayPatterns[pattern].clientRuntimeOverride =
      'MIN.OTHER.rg0';
    assert.throws(
      () => enforceR1SecurityConfig(invalid),
      /clientRuntimeOverride.*conflicts/
    );
  }
  assert.throws(
    () =>
      buildR1SecurityConfig({
        ...input,
        environmentConfig: {
          ...environment,
          client_runtime_override: undefined,
        },
      }),
    /client_runtime_override/
  );
});

const mappedIssuers = [
  'https://dev.loginproxy.gov.bc.ca/auth/realms/standard',
  'https://test.loginproxy.gov.bc.ca/auth/realms/standard',
];
const mappedEndpoints = mappedIssuers.map((issuer) => ({
  issuer,
  token_endpoint: `${issuer}/protocol/openid-connect/token`,
}));
const mappedEnvironment: EnvironmentConfig = {
  ...environment,
  sdx_token_exchange_token_url: undefined,
  sdx_token_exchange_endpoints: mappedEndpoints,
  sdx_trusted_issuers: mappedIssuers,
};
const mappedInput = {
  environment: 'dev',
  environmentConfig: mappedEnvironment,
  service,
  requesterDetails,
  managedApplicationScopes,
};
function emptyMappingResources() {
  return {
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer.r1': { upgrades: {} },
        'sdx-p2p-consumer-access.r1': {},
      },
    },
    serviceResources: {
      gatewayPatterns: { 'sdx-p2p-provider.r1': { upgrades: {} } },
    },
  };
}

test('carries exact mappings through authoritative R1 settings into Kong config', () => {
  const security = buildR1SecurityConfig(mappedInput);
  assert.deepEqual(security.consumer.token.allowedIss, mappedIssuers);
  assert.deepEqual(
    security.consumer.tokenExchange.tokenEndpoints,
    mappedEndpoints
  );
  assert.equal(security.consumer.tokenExchange.tokenEndpoint, undefined);
  const plugin = edgeTokenExchangePluginConfig({
    runtimeGroupName: 'pzgw',
    environment: 'dev',
    ...security.consumer.tokenExchange,
  });
  assert.deepEqual(plugin.token_endpoints, mappedEndpoints);
  assert.equal('token_endpoint' in plugin, false);
});

test('upgrades approved legacy snapshots to mappings while rejecting removed or altered security settings', () => {
  const resources = enforceR1SecurityConfig({
    ...mappedInput,
    ...emptyMappingResources(),
    environmentConfig: {
      ...mappedEnvironment,
      sdx_token_exchange_endpoints: undefined,
      sdx_token_exchange_token_url: mappedEndpoints[0].token_endpoint,
    },
  });
  const input = { ...mappedInput, ...resources };
  const result = enforceR1SecurityConfig(input, {
    requireManagedUpgrades: true,
  });
  const upgraded =
    result.clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
      .tokenExchange;
  assert.deepEqual(upgraded.tokenEndpoints, mappedEndpoints);
  assert.equal('tokenEndpoint' in upgraded, false);
  assert.equal(
    resources.clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
      .tokenExchange.tokenEndpoint,
    mappedEndpoints[0].token_endpoint
  );
  assert.deepEqual(
    enforceR1SecurityConfig(
      { ...mappedInput, ...result },
      { requireManagedUpgrades: true }
    ),
    result
  );
  for (const change of [
    (upgrade: Record<string, any>) => {
      delete upgrade.tokenExchange;
    },
    (upgrade: Record<string, any>) => {
      delete upgrade.tokenExchange.tokenEndpoint;
    },
    (upgrade: Record<string, any>) => {
      upgrade.tokenExchange.tokenEndpoint = 'https://attacker.example/token';
    },
    (upgrade: Record<string, any>) => {
      upgrade.tokenExchange.clientId = 'attacker';
    },
    (upgrade: Record<string, any>) => {
      upgrade.tokenExchange.tokenEndpoints = mappedEndpoints;
    },
    (upgrade: Record<string, any>) => {
      delete upgrade.tokenExchange.tokenEndpoint;
      upgrade.tokenExchange.tokenEndpoints = [mappedEndpoints[0]];
    },
  ]) {
    const invalid = structuredClone(input);
    change(
      invalid.clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
    );
    assert.throws(
      () => enforceR1SecurityConfig(invalid, { requireManagedUpgrades: true }),
      /required|conflicts/
    );
  }
});

test('Cedar accepts mapped connections and rejects endpoint downgrades or substituted mappings', () => {
  const resources = enforceR1SecurityConfig({
    ...mappedInput,
    ...emptyMappingResources(),
  });
  const context = {
    clientId: 'consumer-subsystem',
    serviceId: service.name,
    environment: 'dev',
    isApproved: true,
    policyVersion: 'SDX.R1.00',
    requesterDetails,
    ...resources,
    combinedScopes: requesterDetails.scopes,
    action: 'preview',
    globals: {
      managedApplicationScopes: normalizedManagedApplicationScopes,
      environment: {
        ...mappedEnvironment,
        gwa_api_url: 'https://gwa.example',
        operator_edge_url: 'https://operator.example',
        ca_token_url: 'https://ca.example',
        public_url: 'https://p2p.example',
      },
    },
  };
  delete context.globals.environment.sdx_token_exchange_token_url;
  const policy = new PolicyService();
  const result = policy.validateConnectionRequest('SDX.R1.00', context);
  assert.equal(result.allowed, true, JSON.stringify(result));
  for (const replacement of [
    { tokenEndpoint: mappedEndpoints[0].token_endpoint },
    { tokenEndpoints: [mappedEndpoints[0]] },
    {
      tokenEndpoints: mappedEndpoints,
      tokenEndpoint: mappedEndpoints[0].token_endpoint,
    },
  ]) {
    const invalid = structuredClone(context);
    const exchange =
      invalid.clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
        .tokenExchange;
    delete exchange.tokenEndpoints;
    Object.assign(exchange, replacement);
    assert.equal(
      policy.validateConnectionRequest('SDX.R1.00', invalid).allowed,
      false
    );
  }
});
