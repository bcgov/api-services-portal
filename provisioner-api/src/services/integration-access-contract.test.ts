import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Value } from '@sinclair/typebox/value';

import { buildApp } from '../app.js';
import { ProblemSchema } from '../errors/problem.js';
import { registerIntegrationAccessRoutes } from '../routes/integrationAccess.js';
import { sdxSchemas } from '../schemas/sdx.js';
import type { OAuthClient } from '../clients/oauth.js';
import type {
  ConnectionRequest,
  ServiceCatalogEntry,
  SubsystemEntry,
} from '../clients/sdx-member/index.js';
import { NewIntegrationAccessRequest } from '../schemas/sdx.js';
import { IntegrationAccessService } from './integration-access-service.js';

const client = {
  name: 'test',
  baseUrl: 'https://example.test',
  configured: true,
  getToken: async () => 'token',
  fetch: async () => new Response(),
} satisfies OAuthClient;

const consumerSubsystem: SubsystemEntry = {
  name: 'Consumer',
  clientId: 'consumer-subsystem',
  privacyZone: 'urn:consumer',
  organization: { name: 'consumer-org' },
  integrationClientIds: ['css-integration'],
};

const catalogService: ServiceCatalogEntry = {
  name: 'claims-service',
  title: 'Claims service',
  version: '2.4.0',
  description: 'Claims',
  environment: 'dev',
  operations: [
    {
      path: '/claims',
      method: 'get',
      summary: 'Read claims',
      operationId: 'getClaims',
      scopes: [{ name: 'Claims.Read' }],
    },
  ],
  subsystem: {
    name: 'Claims',
    clientId: 'claims-subsystem',
    privacyZone: 'urn:claims',
    organization: { name: 'claims-org' },
    integrationClientIds: [],
  },
};

const request = {
  requester: { displayName: 'Jane Doe', email: 'jane@example.gov.bc.ca' },
  clientId: 'css-client',
  policyVersion: 'SDX.R1.00',
  privacyZone: 'urn:consumer',
  resourceServers: [
    {
      id: 'claims-subsystem',
      environment: 'dev',
      services: [{ name: 'claims-service', scopes: ['Claims.Read'] }],
    },
  ],
};

function requestWithVersion(version: string): any {
  const versionedRequest = structuredClone(request);
  versionedRequest.resourceServers[0].services[0] = {
    ...versionedRequest.resourceServers[0].services[0],
    version,
  };
  return versionedRequest;
}

function serviceWithApi(api: Record<string, unknown>) {
  const service = new IntegrationAccessService(client);
  (service as unknown as { api: Record<string, unknown> }).api = {
    listCatalogScopes: async () => [
      {
        name: 'Claims.Read',
        services: [
          {
            name: catalogService.name,
            environment: catalogService.environment,
          },
        ],
      },
    ],
    ...api,
  };
  (
    service as unknown as {
      policyService: {
        supportsPolicyVersion: () => boolean;
        getDefaultResources: () => unknown;
      };
    }
  ).policyService = {
    supportsPolicyVersion: () => true,
    getDefaultResources: () => ({ clientResources: {}, serviceResources: {} }),
  };
  return service;
}

async function partnerApp() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const auth = { issuer: 'https://issuer.example', audience: 'sdx', jwksUrl: 'https://issuer.example/keys', requiredScope: 'sdx:partner' };
  const app = await buildApp({ listener: 'partner', auth,
    authKey: createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test' }] }),
  });
  const token = await new SignJWT({ scope: auth.requiredScope }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(auth.issuer).setAudience(auth.audience).setSubject('css').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  return { app, headers: { authorization: `Bearer ${token}` } };
}

test('partner API documents the callback path implemented by CSS', async () => {
  const { app, headers } = await partnerApp();
  try {
    await app.ready();
    const spec = app.swagger() as any;
    const callbacks =
      spec.paths['/integrations/{integrationId}/access-requests'].post.callbacks
        .provisionAllowedServices;

    assert.ok(
      callbacks['/requests/{$request.params#/integrationId}/p2p-allowed-access']
    );
    assert.equal(
      callbacks[
        '/requests/{$request.params#/integrationId}/sdx-allowed-services'
      ],
      undefined
    );
    assert.deepEqual(
      spec.paths['/integrations/{integrationId}/access-requests'].post.tags,
      ['Integration Requests']
    );
    assert.equal(
      spec.paths['/integrations/{integrationId}/onboarding/complete'],
      undefined
    );
    assert.equal(
      app.hasRoute({
        method: 'POST',
        url: '/v1/integrations/:integrationId/onboarding/complete',
      }),
      false
    );
  } finally {
    await app.close();
  }
});

test('partner OpenAPI documents both sources of pending allowed services', async () => {
  const { app } = await partnerApp();
  try {
    await app.ready();
    const spec = app.swagger() as any;
    const status = spec.paths['/integrations/{integrationId}/allowed-services']
      .get.parameters.find(({ name }: { name: string }) => name === 'status');
    assert.match(status.description, /awaiting provider approval or held for consumer onboarding/);
  } finally {
    await app.close();
  }
});

test('internal listener documents onboarding complete', async () => {
  const app = await buildApp();
  try {
    await app.ready();
    const spec = app.swagger() as any;
    assert.deepEqual(
      spec.paths['/integrations/{integrationId}/onboarding/complete'].post.tags,
      ['Onboarding']
    );
    assert.equal(
      spec.paths['/integrations/{integrationId}/access-requests'],
      undefined
    );
    assert.equal(
      app.hasRoute({
        method: 'POST',
        url: '/v1/integrations/:integrationId/onboarding/complete',
      }),
      true
    );
  } finally {
    await app.close();
  }
});

test('partner integration routes do not include onboarding complete', async () => {
  const app = Fastify().withTypeProvider<TypeBoxTypeProvider>();
  for (const schema of sdxSchemas) app.addSchema(schema);
  app.addSchema(ProblemSchema);
  app.decorate('controllers', {
    integration: {
      createIntegrationAccessRequest: async () => ({
        submissionId: 'unused',
        results: {},
      }),
    },
  });
  await app.register(registerIntegrationAccessRoutes, { prefix: '/v1' });
  await app.ready();
  try {
    assert.equal(
      app.hasRoute({
        method: 'POST',
        url: '/v1/integrations/:integrationId/onboarding/complete',
      }),
      false
    );
    assert.equal(
      app.hasRoute({
        method: 'POST',
        url: '/v1/integrations/:integrationId/access-requests',
      }),
      true
    );
  } finally {
    await app.close();
  }
});

test('access-request service version remains optional for existing callers', async () => {
  assert.equal(Value.Check(NewIntegrationAccessRequest, request), true);

  const upserts: unknown[] = [];
  const service = serviceWithApi({
    listConnections: async () => [],
    getOASService: async () => catalogService,
    upsertConnection: async (_organization: string, body: unknown) => {
      upserts.push(body);
      return { status: 200, result: 'created' };
    },
  });

  await service.submitIntegrationAccessRequest(
    'submission-1',
    consumerSubsystem,
    'css-integration',
    request
  );

  assert.equal(upserts.length, 1);
  assert.equal(
    (upserts[0] as any).requesterDetails.service.version,
    catalogService.version
  );
});

test('access requests reject a supplied version that differs from the catalog', async () => {
  const service = serviceWithApi({
    listConnections: async () => [],
    getOASService: async () => catalogService,
    upsertConnection: async () => ({ status: 200, result: 'created' }),
  });
  const versionedRequest = requestWithVersion('1.0.0');

  await assert.rejects(
    service.submitIntegrationAccessRequest(
      'submission-1',
      consumerSubsystem,
      'css-integration',
      versionedRequest
    ),
    /version '1\.0\.0' does not match catalog version '2\.4\.0'/
  );
});

test('route accepts a matching version and persists the reviewed version', async () => {
  const { app, headers } = await partnerApp();
  const upserts: any[] = [];

  try {
    await app.ready();
    const services = app.services as any;
    services.cssOnboarding.getHeldAccessRequest = async () => undefined;
    services.sdxMember.findSubsystemByIntegrationClientId = async () =>
      consumerSubsystem;
    services.integrationAccess.api = {
      listCatalogScopes: async () => [
        {
          name: 'Claims.Read',
          services: [
            {
              name: catalogService.name,
              environment: catalogService.environment,
            },
          ],
        },
      ],
      listConnections: async () => [],
      getOASService: async () => catalogService,
      upsertConnection: async (_organization: string, body: unknown) => {
        upserts.push(body);
        return { status: 200, result: 'created' };
      },
    };
    services.integrationAccess.policyService = {
      supportsPolicyVersion: () => true,
      getDefaultResources: () => ({
        clientResources: {},
        serviceResources: {},
      }),
    };
    services.activity.publishActivity = async () => undefined;

    const response = await app.inject({
      headers,
      method: 'POST',
      url: '/v1/integrations/css-integration/access-requests',
      payload: requestWithVersion('2.4.0'),
    });

    assert.equal(response.statusCode, 200);
    assert.equal(upserts.length, 1);
    assert.equal(
      upserts[0].requesterDetails.service.version,
      catalogService.version
    );
  } finally {
    await app.close();
  }
});

test('route schema rejects a supplied blank version before the handler', async () => {
  const { app, headers } = await partnerApp();
  let called = false;

  try {
    await app.ready();
    (app.controllers.integration as any).createIntegrationAccessRequest =
      async () => {
        called = true;
        return { submissionId: 'unexpected', results: {} };
      };

    const blankRequest = requestWithVersion('');
    assert.equal(Value.Check(NewIntegrationAccessRequest, blankRequest), false);

    const response = await app.inject({
      headers,
      method: 'POST',
      url: '/v1/integrations/css-integration/access-requests',
      payload: blankRequest,
    });

    assert.equal(response.statusCode, 400);
    assert.equal(called, false);
  } finally {
    await app.close();
  }
});
test('allowed-services responses contain the authoritative catalog version', async () => {
  const connection: ConnectionRequest = {
    clientId: consumerSubsystem.clientId,
    serviceId: catalogService.name,
    environment: 'dev',
    policyVersion: 'SDX.R1.00',
    isApproved: true,
    isActive: true,
    requesterDetails: {
      submissionId: 'submission-1',
      scopes: ['Claims.Read'],
      client: {
        integrationId: 'css-integration',
        clientId: 'css-client',
      },
      service: {
        clientId: catalogService.subsystem.clientId,
        version: catalogService.version,
      },
    },
  };
  const service = serviceWithApi({
    listCatalogSubsystems: async () => [consumerSubsystem],
    listConnections: async () => [connection],
    getOASService: async () => ({
      ...catalogService,
      version: '3.0.0',
    }),
  });

  const result = await service.buildIntegrationAllowedServices(
    'css-integration',
    'dev',
    'approved'
  );

  assert.deepEqual(result.resourceServers[0].services, [
    {
      name: 'claims-service',
      version: '2.4.0',
      scopes: ['Claims.Read'],
    },
  ]);
});

test('legacy connections pin the reviewed version without changing approval state', async () => {
  const upserts: any[] = [];
  const service = serviceWithApi({
    listConnections: async () => [
      {
        clientId: consumerSubsystem.clientId,
        serviceId: catalogService.name,
        environment: 'dev',
        policyVersion: 'SDX.R1.00',
        isApproved: true,
        isActive: true,
        requesterDetails: {
          submissionId: 'submission-1',
          requester: { name: 'Jane Doe', email: 'jane@example.gov.bc.ca' },
          scopes: ['Claims.Read'],
          client: {
            integrationId: 'css-integration',
            clientId: 'css-client',
            privacyZone: 'urn:consumer',
          },
          service: { clientId: catalogService.subsystem.clientId },
        },
      },
    ],
    getOASService: async () => catalogService,
    upsertConnection: async (_organization: string, body: unknown) => {
      upserts.push(body);
      return { status: 200, result: 'updated' };
    },
  });

  const result = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'css-integration',
    request
  );

  assert.equal(result.results[catalogService.name], 'already approved');
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].isApproved, true);
  assert.equal(upserts[0].isActive, undefined);
  assert.equal(
    upserts[0].requesterDetails.service.version,
    catalogService.version
  );
});

test('catalog version changes require reapproval for a pinned connection', async () => {
  const upserts: any[] = [];
  const service = serviceWithApi({
    listConnections: async () => [
      {
        clientId: consumerSubsystem.clientId,
        serviceId: catalogService.name,
        environment: 'dev',
        policyVersion: 'SDX.R1.00',
        isApproved: true,
        isActive: true,
        requesterDetails: {
          submissionId: 'submission-1',
          requester: { name: 'Jane Doe', email: 'jane@example.gov.bc.ca' },
          scopes: ['Claims.Read'],
          client: {
            integrationId: 'css-integration',
            clientId: 'css-client',
            privacyZone: 'urn:consumer',
          },
          service: {
            clientId: catalogService.subsystem.clientId,
            version: '1.0.0',
          },
        },
      },
    ],
    getOASService: async () => catalogService,
    upsertConnection: async (_organization: string, body: unknown) => {
      upserts.push(body);
      return { status: 200, result: 'updated' };
    },
  });

  const result = await service.submitIntegrationAccessRequest(
    'submission-2',
    consumerSubsystem,
    'css-integration',
    request
  );

  assert.equal(
    result.results[catalogService.name],
    'updated version, submitted for re-approval'
  );
  assert.equal(upserts[0].isApproved, false);
  assert.equal(upserts[0].isActive, undefined);
  assert.equal(
    upserts[0].requesterDetails.service.version,
    catalogService.version
  );
});
