import { Type } from '@sinclair/typebox';
import { partnerErrors } from '../openapi/partner-errors.js';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';

import {
  IntegrationAccessRequest,
  IntegrationStatus,
  NewIntegrationAccessRequest,
  NewIntegrationAccessRequestResponse,
} from '../schemas/sdx.js';

const ENVIRONMENT_DESC =
  'Target environment (for example `dev`, `test`, or `prod`) the subsystems are scoped to.';
const CLIENT_ID_DESC = 'Identifier of the OAuth Integration Client ID';
const STATUS_DESC =
  '`pending` returns services awaiting provider approval or held for consumer onboarding. `approved` returns services approved by the provider.';

const INTEGRATION_ID_DESC =
  'Identifier of the integration that allowed-services should be filtered or provisioned for.';

const AllowedServicesResponse = Type.Ref(IntegrationAccessRequest, {
  description:
    'Services matching the requested environment and access status.',
  examples: [
    {
      submissionId: '9f3c2f3a-1c1e-4c79-8e34-9f6f2b6b9d8a',
      integrationId: 'integration-42',
      clientId: 'integration-42',
      resourceServers: [
        {
          id: 'claims',
          environment: 'dev',
          services: [
            { scopes: ['Claims.Read'], name: 'claims-svc', version: '1.0.0' },
          ],
        },
      ],
    },
  ],
});

const security = [{ jwt: [] }];

export const registerIntegrationAccessRoutes: FastifyPluginAsyncTypebox =
  async (app) => {
    app.get(
      '/integrations/:integrationId',
      {
        schema: {
          tags: ['Integration Requests'],
          summary: 'Get integration status',
          operationId: 'getIntegrationStatus',
          description:
            'Returns whether an integration is registered as an SDX subsystem, and its subsystem attributes if so. Unknown integrations return 200 with status unregistered.',
          security,
          params: Type.Object({
            integrationId: Type.String({
              description: CLIENT_ID_DESC,
              examples: ['claims'],
            }),
          }),
          response: {
            200: Type.Ref(IntegrationStatus),
            ...partnerErrors(400, 401, 403, 500, 502),
          },
        },
      },
      async (req) =>
        app.controllers.integration.getIntegrationStatus({
          integrationId: req.params.integrationId,
        })
    );

    app.get(
      '/integrations/:integrationId/allowed-services',
      {
        schema: {
          tags: ['Integration Requests'],
          summary: 'List allowed access',
          operationId: 'getSubsystemAllowedServices',
          description:
            'Returns integration access filtered by environment and status. A pending lookup returns services from the pending onboarding hold when one exists. Otherwise it returns connections awaiting provider approval. Invalid held service details return 400. Unknown integrations without a pending hold, unregistered integrations queried for approved access, and invalid query values return 400. A known integration without matching services returns an empty grant; conflicting connection identity, missing catalog versions, or scopes no longer declared for connections return 409. Upstream failures return 502. Provider approval is sufficient for an approved grant regardless of activation; activation controls runtime routing. Approved versions remain pinned to the reviewed version.',
          security,
          params: Type.Object({
            integrationId: Type.String({
              description: CLIENT_ID_DESC,
              examples: ['claims'],
            }),
          }),
          querystring: Type.Object({
            environment: Type.String({
              description: ENVIRONMENT_DESC,
              examples: ['apsdev'],
            }),
            status: Type.Union(
              [Type.Literal('approved'), Type.Literal('pending')],
              {
                description: STATUS_DESC,
                examples: ['pending'],
              }
            ),
          }),

          response: {
            200: AllowedServicesResponse,
            ...partnerErrors(400, 401, 403, 409, 500, 502),
          },
        },
      },
      async (req) =>
        app.controllers.integration.getIntegrationAllowedServices({
          integrationClientId: req.params.integrationId,
          environment: req.query.environment,
          status: req.query.status,
        })
    );

    app.post(
      '/integrations/:integrationId/access-requests',
      {
        schema: {
          tags: ['Integration Requests'],
          summary: 'New access request',
          operationId: 'createIntegrationAccessRequest',
          description:
            'Treats resourceServers as the complete desired access snapshot across all environments after validating all requested services, optional catalog versions and scopes. Omitted approved connections are revoked and omitted pending requests are deleted. If the integration has no linked SDX subsystem or still has an onboarding hold, the submission replaces any held request and each service result is `held for onboarding`. Invalid or stale request values return 400; a registered integration with no organization returns 404; conflicting existing connections return 409; SDX catalog failures (including removed services) return 502. Consumer scope revocations are applied immediately. Added scopes and version changes require provider approval. Approval or revocation of a registered request triggers the `provisionAllowedServices` callback containing the complete approved state across all environments.',
          security,
          params: Type.Object({
            integrationId: Type.String({
              description: INTEGRATION_ID_DESC,
              examples: ['claims'],
            }),
          }),
          body: Type.Ref(NewIntegrationAccessRequest),
          response: {
            200: Type.Ref(NewIntegrationAccessRequestResponse),
            ...partnerErrors(400, 401, 403, 404, 409, 500, 502),
          },
          callbacks: {
            provisionAllowedServices: {
              '/requests/{$request.params#/integrationId}/p2p-allowed-access': {
                put: {
                  requestBody: {
                    required: true,
                    content: {
                      'application/json': {
                        schema: {
                          $ref: '#/components/schemas/IntegrationAccessRequest',
                        },
                      },
                    },
                  },
                  responses: {
                    '2XX': {
                      description:
                        'Partner acknowledged receipt of the complete approved-state snapshot.',
                    },
                  },
                },
              },
            },
          },
        },
      },
      async (req) =>
        app.controllers.integration.createIntegrationAccessRequest({
          integrationId: req.params.integrationId,
          request: req.body,
        })
    );
  };
