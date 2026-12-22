import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PolicyService } from '../../policy-service.js';

test('validates R0 privacy-zone token-exchange requests by environment', () => {
  const policy = new PolicyService();
  const request = {
    clientId: 'MIN.CITZ.EXAMPLE-UI',
    isApproved: false,
    isActive: false,
    policyVersion: 'SDX.R0.00',
    requesterDetails: {
      submissionId: 'sanitized-test-run',
      requester: {
        name: 'approved-requester-reference',
      },
      scopes: ['example:read', 'example:create'],
      client: {
        integrationId: 'consumer-browser-client',
        clientId: 'consumer-browser-client',
        privacyZone: 'urn:example:consumer:privacy-zone',
      },
      service: {
        clientId: 'MIN.EXAMPLE.RESOURCE-SERVER',
        privacyZone: 'urn:example:provider:privacy-zone',
      },
    },
    clientResources: {
      gatewayPatterns: {
        'sdx-p2p-consumer-access.r1': {
          integrationClientId: 'consumer-browser-client',
        },
        'sdx-p2p-consumer.r1': {
          stripPath: false,
          clientRuntimeOverride: 'MIN.EXAMPLE.pzgw',
          upgrades: {
            sign: {},
            verify: {},
            token: {
              allowedAud: 'consumer-browser-client',
              allowedIss: ['https://issuer.example/realms/standard'],
              consumerMatch: true,
              consumerMatchClaim: 'azp',
              consumerMatchClaimCustomId: true,
            },
            acl: {},
            tokenExchange: {
              clientId: 'runtime-token-exchange-client',
              tokenEndpoint: 'https://issuer.example/realms/standard/token',
              scopes: [
                'example:read',
                'example:create',
                'urn:example:provider:privacy-zone',
              ],
              audience: 'MIN.EXAMPLE.RESOURCE-SERVER',
            },
          },
        },
      },
    },
    serviceResources: {
      gatewayPatterns: {
        'sdx-p2p-provider.r1': {
          upstreamUrl: 'http://provider-api.example/sdx/api/v1',
          useSni: 'true',
          upgrades: {
            mtlsAuth: {},
            mtlsAcl: {},
            sign: {},
            verify: {},
            token: {
              allowedAud: 'MIN.EXAMPLE.RESOURCE-SERVER',
              allowedIss: ['https://issuer.example/realms/standard'],
              consumerMatch: false,
            },
          },
        },
      },
    },
    combinedScopes: ['example:read', 'example:create'],
    action: 'CREATE',
    globals: {
      environment: {
        client_id: 'p2p-provisioner',
        oauth_token_url: 'https://aps.example/oauth/token',
        kong_admin_url: 'http://kong-admin.example',
        gwa_api_url: 'https://gwa.example',
        operator_edge_url: 'https://operator.example',
        ca_token_url: 'https://ca.example/token',
        public_url: 'https://portal.example',
        sdx_token_exchange_client_id: 'r1-edge-client-is-ignored-by-r0',
        sdx_token_exchange_token_url:
          'https://issuer.example/realms/standard/protocol/openid-connect/token',
        sdx_trusted_issuers: ['https://issuer.example/realms/standard'],
      },
    },
  };

  for (const environment of ['apsdev', 'apstst', 'dev', 'stg', 'prod']) {
    const result = policy.validateConnectionRequest('SDX.R0.00', {
      ...request,
      serviceId: `${environment.toUpperCase()}.MIN.EXAMPLE.SERVICE.v0`,
      environment,
    });
    const expected = environment === 'prod' ? 'deny' : 'allow';
    assert.equal(
      result.decision,
      expected,
      `${environment}: ${result.errors.join('; ')}`
    );
    assert.equal(result.allowed, expected === 'allow');
  }

  const withManagedScopes = new PolicyService().validateConnectionRequest(
    'SDX.R0.00',
    {
      clientId: 'MIN.CITZ.EXAMPLE-UI',
      serviceId: 'APSTST.MIN.EXAMPLE.SERVICE.v0',
      environment: 'dev',
      isApproved: true,
      policyVersion: 'SDX.R0.00',
      requesterDetails: {
        submissionId: 'submission-1',
        requester: { name: 'Janis' },
        scopes: [],
        client: { clientId: 'consumer-browser-client' },
        service: { clientId: 'MIN.EXAMPLE.RESOURCE-SERVER' },
      },
      clientResources: {},
      serviceResources: {},
      combinedScopes: [],
      action: 'apply',
      globals: {
        managedApplicationScopes: ['demo.read'],
        environment: {
          client_id: 'p2p-provisioner',
          oauth_token_url: 'https://aps.example/oauth/token',
          kong_admin_url: 'http://kong-admin.example',
          gwa_api_url: 'https://gwa.example',
          operator_edge_url: 'https://operator.example',
          ca_token_url: 'https://ca.example/token',
          public_url: 'https://portal.example',
        },
      },
    }
  );
  assert.equal(withManagedScopes.allowed, false);
  assert.equal(withManagedScopes.decision, 'error');
});
