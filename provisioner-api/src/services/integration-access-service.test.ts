import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';
import type { OAuthClient } from '../clients/oauth.js';
import type {
  BatchResult,
  ConnectionRequest,
  ConnectionRequestInput,
  ResourceScopeEntry,
  SdxMemberApiClient,
  ServiceCatalogEntry,
  SubsystemEntry,
} from '../clients/sdx-member/index.js';
import type { TNewIntegrationAccessRequest } from '../schemas/sdx.js';
import { IntegrationAccessService } from './integration-access-service.js';
import { resetEnvironmentsCache } from '../config/environments.js';

let environmentDirectory: string;
let previousEnvironmentPath: string | undefined;

before(() => {
  environmentDirectory = mkdtempSync(join(tmpdir(), 'aps-4995-access-'));
  const configPath = join(environmentDirectory, 'environments.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      dev: {
        oauth_token_url: 'https://issuer.example/token',
        kong_admin_url: 'http://kong-admin',
        client_runtime_override: 'MIN.CITZ.pzgw',
        sdx_token_exchange_client_id: 'sdx-edge-exchange',
        sdx_token_exchange_token_url: 'https://issuer.example/token',
        sdx_trusted_issuers: ['https://issuer.example'],
      },
      prod: {
        oauth_token_url: 'https://issuer.example/token',
        kong_admin_url: 'http://kong-admin',
        client_runtime_override: 'MIN.CITZ.pzgw',
        sdx_token_exchange_client_id: 'sdx-edge-exchange',
        sdx_token_exchange_token_url: 'https://issuer.example/token',
        sdx_trusted_issuers: ['https://issuer.example'],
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

const consumerSubsystem: SubsystemEntry = {
  name: 'Consumer',
  clientId: 'consumer-subsystem',
  integrationClientIds: ['integration-a'],
  organization: { name: 'consumer-org' },
  privacyZone: 'citizen',
};

function catalogService(
  name: string,
  providerId: string,
  environment = 'dev',
  declaredScopes = ['read', 'write']
): ServiceCatalogEntry {
  return {
    name,
    title: name,
    version: '1.0.0',
    description: `${name} service`,
    environment,
    operations: [
      {
        path: '/resource',
        method: 'get',
        summary: 'Get resource',
        operationId: `get-${name}`,
        scopes: declaredScopes.map((scope) => ({ name: scope })),
      },
    ],
    subsystem: {
      name: providerId,
      clientId: providerId,
      integrationClientIds: [],
      organization: { name: `${providerId}-org` },
      privacyZone: 'health',
    },
  };
}

function accessRequest(
  resourceServers: TNewIntegrationAccessRequest['resourceServers'],
  overrides: Partial<TNewIntegrationAccessRequest> = {}
): TNewIntegrationAccessRequest {
  return {
    requester: { displayName: 'Jane Doe', email: 'jane@example.test' },
    clientId: 'oauth-client-a',
    policyVersion: 'SDX.R1.00',
    privacyZone: 'citizen',
    resourceServers,
    ...overrides,
  };
}

interface FakeApiOptions {
  catalog?: Record<string, ServiceCatalogEntry>;
  connections?: ConnectionRequest[];
  subsystems?: SubsystemEntry[];
  upsert?: (org: string, input: ConnectionRequestInput) => Promise<BatchResult>;
  remove?: (
    org: string,
    id: string,
    action?: 'revoke'
  ) => Promise<BatchResult>;
  logger?: FastifyBaseLogger;
  scopeCatalog?: ResourceScopeEntry[];
}

function scopeCatalogForServices(
  services: ServiceCatalogEntry[]
): ResourceScopeEntry[] {
  const entries = new Map<string, ResourceScopeEntry>();
  for (const service of services) {
    for (const operation of service.operations) {
      for (const scope of operation.scopes || []) {
        if (typeof scope === 'string') continue;
        const existing = entries.get(scope.name) || {
          name: scope.name,
          description: scope.description,
          services: [],
        };
        if (!existing.services.some((entry) => entry.name === service.name)) {
          existing.services.push({
            name: service.name,
            environment: service.environment,
            version: service.version,
          });
        }
        entries.set(scope.name, existing);
      }
    }
  }
  return Array.from(entries.values());
}

function createService(options: FakeApiOptions = {}) {
  const writes: Array<{ org: string; input: ConnectionRequestInput }> = [];
  const removals: Array<{ org: string; id: string; action?: 'revoke' }> = [];
  const operations: string[] = [];
  const lifecycleWrites: Array<{
    org: string;
    id: string;
    input: { action: string };
  }> = [];
  const catalog = options.catalog || {};
  const api = {
    listCatalogScopes: async () =>
      options.scopeCatalog || scopeCatalogForServices(Object.values(catalog)),
    getOASService: async (name: string) => {
      const service = catalog[name];
      if (!service) throw new Error(`Unexpected catalog lookup: ${name}`);
      return service;
    },
    listConnections: async () => options.connections || [],
    listCatalogSubsystems: async () =>
      options.subsystems || [consumerSubsystem],
    upsertConnection: async (org: string, input: ConnectionRequestInput) => {
      writes.push({ org, input });
      operations.push('upsert:' + input.serviceId);
      return options.upsert
        ? options.upsert(org, input)
        : { status: 200, result: 'updated' };
    },
    deleteConnection: async (
      org: string,
      id: string,
      action?: 'revoke'
    ) => {
      removals.push({ org, id, action });
      operations.push('remove:' + id);
      return options.remove
        ? options.remove(org, id, action)
        : { status: 200, result: action ? 'revoked' : 'deleted' };
    },
    lifecycleConnection: async (
      org: string,
      id: string,
      input: { action: string }
    ) => {
      lifecycleWrites.push({ org, id, input });
      return { status: 200, result: 'updated' };
    },
  } as unknown as SdxMemberApiClient;

  const service = new IntegrationAccessService(
    {} as OAuthClient,
    options.logger
  );
  Object.assign(service, { api });
  return { service, writes, removals, operations, lifecycleWrites };
}

function existingConnection(
  overrides: Partial<ConnectionRequest> = {}
): ConnectionRequest {
  return {
    id: 'connection-1',
    clientId: consumerSubsystem.clientId,
    serviceId: 'service-a',
    environment: 'dev',
    policyVersion: 'SDX.R1.00',
    isApproved: true,
    isActive: true,
    requesterDetails: {
      submissionId: 'submission-100-a',
      requester: { name: 'Jane Doe', email: 'jane@example.test' },
      scopes: ['read'],
      client: {
        integrationId: 'integration-a',
        clientId: 'oauth-client-a',
        privacyZone: 'citizen',
      },
      service: {
        clientId: 'provider-a',
        privacyZone: 'health',
        version: '1.0.0',
      },
    },
    ...overrides,
  };
}

test('validates every requested service before writing any connection', async () => {
  const { service, writes } = createService({
    catalog: {
      'a-valid': catalogService('a-valid', 'provider-a'),
      'z-invalid': catalogService('z-invalid', 'provider-a', 'prod'),
    },
  });

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-1',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [
            { name: 'a-valid', scopes: ['read'] },
            { name: 'z-invalid', scopes: ['read'] },
          ],
        },
      ])
    ),
    /does not match requested resource server environment/
  );

  assert.deepEqual(writes, []);
});

test('rejects blank OAuth client IDs and unsupported policies before catalog access', async () => {
  let catalogReads = 0;
  const { service, writes } = createService();
  Object.assign(service.api, {
    getOASService: async () => {
      catalogReads++;
      throw new Error('must not be called');
    },
  });
  const request = accessRequest([
    {
      id: 'provider-a',
      environment: 'dev',
      services: [{ name: 'service-a', scopes: [] }],
    },
  ]);

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-1',
      consumerSubsystem,
      'integration-a',
      { ...request, clientId: '   ' }
    ),
    /OAuth client ID must not be blank/
  );
  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-1',
      consumerSubsystem,
      'integration-a',
      { ...request, policyVersion: 'SDX.UNKNOWN' }
    ),
    /Policy SDX.UNKNOWN not found in registry/
  );

  assert.equal(catalogReads, 0);
  assert.deepEqual(writes, []);
});

test('merges duplicate services and scopes while allowing an empty scope set', async () => {
  const { service, writes } = createService({
    catalog: {
      'empty-service': catalogService('empty-service', 'provider-a', 'dev', []),
      'scoped-service': catalogService('scoped-service', 'provider-a'),
    },
  });

  const response = await service.submitIntegrationAccessRequest(
    ' submission-1 ',
    consumerSubsystem,
    ' integration-a ',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [
          { name: 'scoped-service', scopes: ['write', 'read', 'write'] },
          { name: 'empty-service', scopes: [] },
        ],
      },
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'scoped-service', scopes: ['read'] }],
      },
    ])
  );

  assert.equal(writes.length, 2);
  assert.deepEqual(
    writes.map(({ input }) => ({
      serviceId: input.serviceId,
      scopes: input.requesterDetails.scopes,
      integrationId: input.requesterDetails.client.integrationId,
    })),
    [
      {
        serviceId: 'empty-service',
        scopes: [],
        integrationId: 'integration-a',
      },
      {
        serviceId: 'scoped-service',
        scopes: ['read', 'write'],
        integrationId: 'integration-a',
      },
    ]
  );
  assert.deepEqual(
    writes.map(
      ({ input }) =>
        (input.clientResources as any).gatewayPatterns['sdx-p2p-consumer.r1']
          .upgrades.tokenExchange.scopes
    ),
    [
      ['read', 'write'],
      ['read', 'write'],
    ]
  );
  assert.deepEqual(response, {
    submissionId: 'submission-1',
    results: {
      'empty-service': 'submitted approval request',
      'scoped-service': 'submitted approval request',
    },
  });
});

test('awaits an added scope and sends it through the consumer organization', async () => {
  let releaseWrite!: () => void;
  let signalWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    signalWriteStarted = resolve;
  });
  const writeGate = new Promise<BatchResult>((resolve) => {
    releaseWrite = () => resolve({ status: 200, result: 'updated' });
  });
  const { service, writes } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [existingConnection()],
    upsert: async () => {
      signalWriteStarted();
      return writeGate;
    },
  });

  let settled = false;
  const pending = service
    .submitIntegrationAccessRequest(
      'submission-2',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-a', scopes: ['write', 'read'] }],
        },
      ])
    )
    .then((result) => {
      settled = true;
      return result;
    });

  await writeStarted;
  assert.equal(settled, false);
  releaseWrite();
  const response = await pending;

  assert.equal(writes.length, 1);
  assert.equal(writes[0].org, 'consumer-org');
  assert.deepEqual(writes[0].input, {
    clientId: 'consumer-subsystem',
    serviceId: 'service-a',
    isApproved: false,
    requesterDetails: {
      submissionId: 'submission-2',
      requester: { name: 'Jane Doe', email: 'jane@example.test' },
      scopes: ['read', 'write'],
      client: {
        integrationId: 'integration-a',
        clientId: 'oauth-client-a',
        privacyZone: 'citizen',
      },
      service: {
        clientId: 'provider-a',
        privacyZone: 'health',
        version: '1.0.0',
      },
    },
  });
  assert.deepEqual(response.results, {
    'service-a': 'added scopes, submitted for re-approval',
  });
});

test('reports an approved scope revocation as applied', async () => {
  const approved = existingConnection({
    requesterDetails: {
      ...existingConnection().requesterDetails,
      scopes: ['read', 'write'],
    },
  });
  const { service, writes } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [approved],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'] }],
      },
    ])
  );

  assert.equal(writes[0].org, 'consumer-org');
  assert.deepEqual(response.results, {
    'service-a': 'revoked scopes applied',
  });
});

test('reports mixed removals and additions separately', async () => {
  const approved = existingConnection({
    requesterDetails: {
      ...existingConnection().requesterDetails,
      scopes: ['delete', 'read'],
    },
  });
  const { service, writes } = createService({
    catalog: {
      'service-a': catalogService('service-a', 'provider-a', 'dev', [
        'delete',
        'read',
        'write',
      ]),
    },
    connections: [approved],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read', 'write'] }],
      },
    ])
  );

  assert.equal(writes[0].org, 'consumer-org');
  assert.deepEqual(response.results, {
    'service-a':
      'revoked scopes applied; added scopes submitted for re-approval',
  });
});

test('revokes every approved connection omitted from an empty snapshot', async () => {
  const connections = [
    existingConnection({ id: 'connection-a', serviceId: 'service-a' }),
    existingConnection({ id: 'connection-b', serviceId: 'service-b' }),
  ];
  const { service, writes, removals } = createService({ connections });
  let scopeCatalogReads = 0;
  Object.assign(service.api, {
    listCatalogScopes: async () => {
      scopeCatalogReads++;
      throw new Error('scope catalog must not block a revoke-all');
    },
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([])
  );

  assert.equal(scopeCatalogReads, 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(removals, [
    { org: 'consumer-org', id: 'connection-a', action: 'revoke' },
    { org: 'consumer-org', id: 'connection-b', action: 'revoke' },
  ]);
  assert.deepEqual(response, {
    submissionId: 'submission-2',
    results: {
      'service-a': 'revoked approved connection',
      'service-b': 'revoked approved connection',
    },
  });
});

test('updates retained access before removing omitted approved and pending connections', async () => {
  const retained = existingConnection({
    id: 'connection-a',
    serviceId: 'service-a',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      scopes: ['read', 'write'],
    },
  });
  const omittedApproved = existingConnection({
    id: 'connection-b',
    serviceId: 'service-b',
  });
  const omittedPending = existingConnection({
    id: 'connection-c',
    serviceId: 'service-c',
    isApproved: false,
    isActive: false,
  });
  const { service, removals, operations } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [retained, omittedApproved, omittedPending],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'] }],
      },
    ])
  );

  assert.deepEqual(operations, [
    'upsert:service-a',
    'remove:connection-b',
    'remove:connection-c',
  ]);
  assert.deepEqual(removals, [
    { org: 'consumer-org', id: 'connection-b', action: 'revoke' },
    { org: 'consumer-org', id: 'connection-c', action: undefined },
  ]);
  assert.deepEqual(response.results, {
    'service-a': 'revoked scopes applied',
    'service-b': 'revoked approved connection',
    'service-c': 'deleted pending request',
  });
});

test('rejects an omitted pending-active connection before applying retained changes', async () => {
  const retained = existingConnection({
    id: 'connection-a',
    serviceId: 'service-a',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      scopes: ['read', 'write'],
    },
  });
  const omittedPendingActive = existingConnection({
    id: 'connection-b',
    serviceId: 'service-b',
    isApproved: false,
    isActive: true,
  });
  const { service, writes, removals, lifecycleWrites } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [retained, omittedPendingActive],
  });

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-2',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-a', scopes: ['read'] }],
        },
      ])
    ),
    /active and awaiting approval/
  );

  assert.deepEqual(writes, []);
  assert.deepEqual(removals, []);
  assert.deepEqual(lifecycleWrites, []);
});

test('retains requested production access while revoking omitted non-production access', async () => {
  const nonProduction = existingConnection({
    id: 'connection-non-production',
    serviceId: 'service-non-production',
    environment: 'dev',
  });
  const production = existingConnection({
    id: 'connection-production',
    serviceId: 'service-production',
    environment: 'prod',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-shared',
      },
    },
  });
  const { service, writes, removals } = createService({
    catalog: {
      'service-production': catalogService(
        'service-production',
        'provider-shared',
        'prod'
      ),
    },
    connections: [nonProduction, production],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-shared',
        environment: 'prod',
        services: [{ name: 'service-production', scopes: ['read'] }],
      },
    ])
  );

  assert.deepEqual(writes, []);
  assert.deepEqual(removals, [
    {
      org: 'consumer-org',
      id: 'connection-non-production',
      action: 'revoke',
    },
  ]);
  assert.deepEqual(response.results, {
    'service-production': 'already approved',
    'service-non-production': 'revoked approved connection',
  });
});

test('repeating the complete multi-environment snapshot is idempotent', async () => {
  const production = existingConnection({
    id: 'connection-production',
    serviceId: 'service-production',
    environment: 'prod',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-shared',
      },
    },
  });
  const { service, writes, removals, lifecycleWrites } = createService({
    catalog: {
      'service-a': catalogService('service-a', 'provider-shared'),
      'service-production': catalogService(
        'service-production',
        'provider-shared',
        'prod'
      ),
    },
    connections: [
      existingConnection({
        requesterDetails: {
          ...existingConnection().requesterDetails,
          service: {
            ...existingConnection().requesterDetails.service,
            clientId: 'provider-shared',
          },
        },
      }),
      production,
    ],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-shared',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'] }],
      },
      {
        id: 'provider-shared',
        environment: 'prod',
        services: [{ name: 'service-production', scopes: ['read'] }],
      },
    ])
  );

  assert.deepEqual(writes, []);
  assert.deepEqual(removals, []);
  assert.deepEqual(lifecycleWrites, []);
  assert.deepEqual(response.results, {
    'service-a': 'already approved',
    'service-production': 'already approved',
  });
});

test('does not remove connections belonging to another consuming subsystem', async () => {
  const { service, removals } = createService({
    connections: [
      existingConnection({
        id: 'unrelated',
        clientId: 'another-subsystem',
      }),
    ],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([])
  );

  assert.deepEqual(removals, []);
  assert.deepEqual(response.results, {});
});

test('ignores another integration connected in a different environment', async () => {
  const { service, removals } = createService({
    connections: [
      existingConnection({
        id: 'other-integration',
        environment: 'prod',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: {
            integrationId: 'integration-b',
            clientId: 'oauth-client-b',
          },
        },
      }),
    ],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([])
  );

  assert.deepEqual(removals, []);
  assert.deepEqual(response.results, {});
});

test('reactivates an approved inactive connection on an exact resubmission', async () => {
  const { service, writes, lifecycleWrites } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [existingConnection({ isActive: false })],
  });

  const response = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'] }],
      },
    ])
  );

  assert.equal(writes.length, 0);
  assert.deepEqual(lifecycleWrites, [
    {
      org: 'provider-a-org',
      id: 'connection-1',
      input: { action: 'activate' },
    },
  ]);
  assert.deepEqual(response.results, {
    'service-a': 'reactivated approved connection',
  });
});

test('fails closed rather than replacing the one-to-one client mapping', async () => {
  const { service, writes } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [
      existingConnection({
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: {
            integrationId: 'integration-b',
            clientId: 'oauth-client-b',
          },
        },
      }),
    ],
  });

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-2',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-a', scopes: ['read'] }],
        },
      ])
    ),
    /already associated with integration 'integration-b' and OAuth client 'oauth-client-b'/
  );
  assert.deepEqual(writes, []);
});

test('fails closed when existing connections contain conflicting client identities', async () => {
  const { service, writes } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [
      existingConnection({
        id: 'connection-a',
        serviceId: 'service-a',
      }),
      existingConnection({
        id: 'connection-b',
        serviceId: 'service-b',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: {
            integrationId: 'integration-a',
            clientId: 'oauth-client-b',
          },
        },
      }),
    ],
  });

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-2',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-a', scopes: ['read'] }],
        },
      ])
    ),
    /connections for more than one integration or OAuth client/
  );

  assert.deepEqual(writes, []);
});

test('does not confuse another consuming subsystem connection with shared connection identity', async () => {
  const { service, writes } = createService({
    catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    connections: [existingConnection({ clientId: 'another-subsystem' })],
  });

  await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'integration-a',
    accessRequest([
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'] }],
      },
    ])
  );

  assert.equal(writes.length, 1);
  assert.equal(writes[0].input.clientId, consumerSubsystem.clientId);
  assert.equal(writes[0].input.serviceId, 'service-a');
});

test('builds deterministic allowed services after filtering the exact integration and environment', async () => {
  const connections: ConnectionRequest[] = [
    existingConnection({
      id: 'unrelated',
      serviceId: 'wrong-service',
      requesterDetails: {
        ...existingConnection().requesterDetails,
        client: { integrationId: 'integration-b', clientId: 'wrong-client' },
      },
    }),
    existingConnection({
      id: 'z',
      serviceId: 'z-service',
      requesterDetails: {
        ...existingConnection().requesterDetails,
        submissionId: 'submission-100-a',
        service: { ...existingConnection().requesterDetails.service, clientId: 'provider-z' },
        scopes: ['write', 'read', 'read'],
      },
    }),
    existingConnection({
      id: 'a',
      serviceId: 'a-service',
      requesterDetails: {
        ...existingConnection().requesterDetails,
        submissionId: 'submission-200-b',
        scopes: [],
      },
    }),
    existingConnection({
      id: 'b',
      serviceId: 'b-service',
      requesterDetails: {
        ...existingConnection().requesterDetails,
        submissionId: 'submission-150-c',
        scopes: ['alpha'],
      },
    }),
  ];
  const { service } = createService({
    connections,
    catalog: {
      'a-service': catalogService('a-service', 'provider-a', 'dev', []),
      'b-service': catalogService('b-service', 'provider-a', 'dev', ['alpha']),
      'z-service': catalogService('z-service', 'provider-z'),
    },
  });

  const response = await service.buildIntegrationAllowedServices(
    'integration-a',
    'dev',
    'approved'
  );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: 'oauth-client-a',
    submissionId: 'submission-200-b',
    resourceServers: [
      {
        id: 'provider-a',
        environment: 'dev',
        services: [
          { name: 'a-service', scopes: [], version: '1.0.0' },
          {
            name: 'b-service',
            scopes: ['alpha'],
            version: '1.0.0',
          },
        ],
      },
      {
        id: 'provider-z',
        environment: 'dev',
        services: [
          {
            name: 'z-service',
            scopes: ['read', 'write'],
            version: '1.0.0',
          },
        ],
      },
    ],
  });
});

test('builds complete approved state across every environment', async () => {
  const prodConnection = existingConnection({
    id: 'connection-prod',
    serviceId: 'service-prod',
    environment: 'prod',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      submissionId: 'submission-200-prod',
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-prod',
      },
    },
  });
  const { service } = createService({
    connections: [existingConnection({ id: 'connection-dev' }), prodConnection],
    catalog: {
      'service-a': catalogService('service-a', 'provider-a', 'dev'),
      'service-prod': catalogService('service-prod', 'provider-prod', 'prod', [
        'read',
      ]),
    },
  });

  const response =
    await service.buildCompleteIntegrationAllowedServices('integration-a');

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: 'oauth-client-a',
    submissionId: 'submission-200-prod',
    resourceServers: [
      {
        id: 'provider-a',
        environment: 'dev',
        services: [{ name: 'service-a', scopes: ['read'], version: '1.0.0' }],
      },
      {
        id: 'provider-prod',
        environment: 'prod',
        services: [
          { name: 'service-prod', scopes: ['read'], version: '1.0.0' },
        ],
      },
    ],
  });
});

test('keeps one resource server as separate entries in each environment', async () => {
  const devConnection = existingConnection({
    id: 'connection-dev',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-shared',
      },
    },
  });
  const prodConnection = existingConnection({
    id: 'connection-prod',
    serviceId: 'service-prod',
    environment: 'prod',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-shared',
      },
    },
  });
  const { service } = createService({
    connections: [devConnection, prodConnection],
    catalog: {
      'service-a': catalogService('service-a', 'provider-shared', 'dev'),
      'service-prod': catalogService(
        'service-prod',
        'provider-shared',
        'prod'
      ),
    },
  });

  const response =
    await service.buildCompleteIntegrationAllowedServices('integration-a');

  assert.deepEqual(response.resourceServers, [
    {
      id: 'provider-shared',
      environment: 'dev',
      services: [{ name: 'service-a', scopes: ['read'], version: '1.0.0' }],
    },
    {
      id: 'provider-shared',
      environment: 'prod',
      services: [
        { name: 'service-prod', scopes: ['read'], version: '1.0.0' },
      ],
    },
  ]);
});

test('complete state retains other environments while excluding a revoked connection', async () => {
  const prodConnection = existingConnection({
    id: 'connection-prod',
    serviceId: 'service-prod',
    environment: 'prod',
    requesterDetails: {
      ...existingConnection().requesterDetails,
      submissionId: 'submission-200-prod',
      service: {
        ...existingConnection().requesterDetails.service,
        clientId: 'provider-prod',
      },
    },
  });
  const { service } = createService({
    connections: [existingConnection({ id: 'connection-dev' }), prodConnection],
    catalog: {
      'service-prod': catalogService('service-prod', 'provider-prod', 'prod', [
        'read',
      ]),
    },
  });

  const response =
    await service.buildCompleteIntegrationAllowedServicesForRevocation(
      'integration-a',
      'connection-dev'
    );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: 'oauth-client-a',
    submissionId: 'submission-200-prod',
    resourceServers: [
      {
        id: 'provider-prod',
        environment: 'prod',
        services: [
          { name: 'service-prod', scopes: ['read'], version: '1.0.0' },
        ],
      },
    ],
  });
});

test('excludes a revoking connection while retaining its callback identity', async () => {
  const { service } = createService({
    connections: [existingConnection()],
  });

  const response =
    await service.buildCompleteIntegrationAllowedServicesForRevocation(
      'integration-a',
      'connection-1'
    );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: 'oauth-client-a',
    submissionId: 'submission-100-a',
    resourceServers: [],
  });
});

test('returns an empty callback without deriving metadata from unrelated connections', async () => {
  const { service } = createService({
    connections: [
      existingConnection({
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: { integrationId: 'integration-b', clientId: 'wrong-client' },
        },
      }),
    ],
  });

  const response = await service.buildIntegrationAllowedServices(
    'integration-a',
    'dev',
    'approved'
  );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: '',
    submissionId: 'unknown',
    resourceServers: [],
  });
});

test('returns an empty callback when a registered integration has no connections', async () => {
  const { service } = createService();

  const response = await service.buildIntegrationAllowedServices(
    'integration-a',
    'dev',
    'pending'
  );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: '',
    submissionId: 'unknown',
    resourceServers: [],
  });
});

test('returns an empty callback when only an unidentifiable legacy connection remains', async () => {
  const { service } = createService({
    connections: [
      existingConnection({
        requesterDetails: {} as ConnectionRequest['requesterDetails'],
      }),
    ],
  });

  const response = await service.buildIntegrationAllowedServices(
    'integration-a',
    'dev',
    'approved'
  );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: '',
    submissionId: 'unknown',
    resourceServers: [],
  });
});

test('returns an empty callback when the integration has connections only in another environment', async () => {
  const { service } = createService({
    connections: [
      existingConnection({
        environment: 'apsdev',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          submissionId: 'submission-apsdev',
        },
      }),
    ],
  });

  const response = await service.buildIntegrationAllowedServices(
    'integration-a',
    'apstst',
    'approved'
  );

  assert.deepEqual(response, {
    integrationId: 'integration-a',
    clientId: 'oauth-client-a',
    submissionId: 'submission-apsdev',
    resourceServers: [],
  });
});

for (const isActive of [false, true]) {
  test(`approved access includes the reviewed provider grant when isActive=${isActive}`, async () => {
    const { service } = createService({
      connections: [existingConnection({ isActive })],
      catalog: { 'service-a': catalogService('service-a', 'provider-a') },
    });
    const response = await service.buildIntegrationAllowedServices(
      'integration-a',
      'dev',
      'approved'
    );
    assert.deepEqual(response, {
      integrationId: 'integration-a',
      clientId: 'oauth-client-a',
      submissionId: 'submission-100-a',
      resourceServers: [
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-a', version: '1.0.0', scopes: ['read'] }],
        },
      ],
    });
  });
  test(`unapproved access has no approved grant when isActive=${isActive}`, async () => {
    const { service } = createService({
      connections: [existingConnection({ isApproved: false, isActive })],
    });
    const response = await service.buildIntegrationAllowedServices(
      'integration-a',
      'dev',
      'approved'
    );
    assert.deepEqual(response.resourceServers, []);
  });
}

test('fails closed on malformed legacy rows during revocation', async () => {
  const { service } = createService({
    connections: [
      existingConnection({ id: 'valid', serviceId: 'service-a' }),
      existingConnection({
        id: 'malformed',
        serviceId: 'service-b',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          submissionId: 'submission-200-b',
          scopes: undefined as unknown as string[],
        },
      }),
      existingConnection({ id: 'revoking', serviceId: 'service-c' }),
    ],
    catalog: {
      'service-a': catalogService('service-a', 'provider-a'),
      'service-b': catalogService('service-b', 'provider-a'),
      'service-c': catalogService('service-c', 'provider-a'),
    },
  });

  await assert.rejects(
    service.buildIntegrationAllowedServices('integration-a', 'dev', 'approved'),
    /does not contain a valid scope list/
  );
  await assert.rejects(
    service.buildCompleteIntegrationAllowedServicesForRevocation(
      'integration-a',
      'revoking'
    ),
    /does not contain a valid scope list/
  );
});

test('fails closed when one integration resolves to multiple OAuth clients', async () => {
  const { service } = createService({
    connections: [
      existingConnection({
        id: 'connection-1',
        serviceId: 'service-a',
      }),
      existingConnection({
        id: 'connection-2',
        serviceId: 'service-b',
        environment: 'prod',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: {
            integrationId: 'integration-a',
            clientId: 'oauth-client-b',
          },
        },
      }),
    ],
  });

  await assert.rejects(
    service.buildCompleteIntegrationAllowedServices('integration-a'),
    /connections for more than one integration or OAuth client across environments 'dev', 'prod'/
  );
});

test('rejects a second OAuth client for another service in the same subsystem environment', async () => {
  const { service, writes } = createService({
    catalog: { 'service-b': catalogService('service-b', 'provider-a') },
    connections: [
      existingConnection({
        serviceId: 'service-a',
        requesterDetails: {
          ...existingConnection().requesterDetails,
          client: {
            integrationId: 'integration-a',
            clientId: 'oauth-client-b',
          },
        },
      }),
    ],
  });

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-2',
      consumerSubsystem,
      'integration-a',
      accessRequest([
        {
          id: 'provider-a',
          environment: 'dev',
          services: [{ name: 'service-b', scopes: ['read'] }],
        },
      ])
    ),
    /already associated with integration 'integration-a' and OAuth client 'oauth-client-b'/
  );
  assert.deepEqual(writes, []);
});
