const {
  deleteRecordByInternalIdThrowErrors,
  getRecords,
  syncRecordsThrowErrors,
} = require('../../../batch/feed-worker');
const {
  ConnectionService,
} = require('../../../services/batch/connection-service');
const { SubsystemService } = require('../../../services/batch/subsystem');
const { OpenAPISpecService } = require('../../../services/batch/oas-service');
const {
  recordActivityWithBlob,
} = require('../../../services/keystone/activity');

jest.mock('../../../batch/feed-worker', () => ({
  deleteRecordByInternalId: jest.fn(),
  deleteRecordByInternalIdThrowErrors: jest.fn(),
  getRecords: jest.fn(),
  removeKeys: jest.fn((record) => record),
  syncRecordsThrowErrors: jest.fn(),
}));

jest.mock('../../../services/batch/subsystem', () => ({
  SubsystemService: jest.fn().mockImplementation(() => ({
    findSubsystemByClientId: jest.fn(),
  })),
}));

jest.mock('../../../services/batch/oas-service', () => ({
  OpenAPISpecService: jest.fn().mockImplementation(() => ({
    findOpenAPISpecByName: jest.fn(),
  })),
}));

jest.mock('../../../services/keystone/activity', () => ({
  recordActivityWithBlob: jest.fn().mockResolvedValue({ id: 'activity-1' }),
}));

describe('ConnectionService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('findConnection', () => {
    it('looks up the connection by client and service', async () => {
      getRecords.mockResolvedValue([{ id: '1', isApproved: false }]);

      const result = await new ConnectionService().findConnection(
        {},
        'LAB.MIN.CLIENT',
        'LAB.MIN.SERVICE.v1'
      );

      expect(result).toEqual({ id: '1', isApproved: false });
      expect(getRecords).toHaveBeenCalledWith(
        {},
        'ConnectionRequest',
        'allConnectionRequests',
        [],
        expect.objectContaining({
          variables: {
            clientId: 'LAB.MIN.CLIENT',
            serviceId: 'LAB.MIN.SERVICE.v1',
          },
        })
      );
    });

    it('returns undefined when there is no connection', async () => {
      getRecords.mockResolvedValue([]);

      expect(
        await new ConnectionService().findConnection({}, 'A', 'B')
      ).toBeUndefined();
    });
  });

  describe('applyR0Requester', () => {
    const caller = { name: 'Updater', email: 'updater@example.com' };
    const r0 = (overrides = {}) => ({
      clientId: 'LAB.MIN.CLIENT',
      serviceId: 'LAB.MIN.SERVICE.v1',
      policyVersion: 'SDX.R0.00',
      ...overrides,
    });
    const existing = {
      id: '1',
      policyVersion: 'SDX.R0.00',
      requesterDetails: JSON.stringify({
        requester: { name: 'Original', email: 'original@example.com' },
      }),
    };

    it('records the caller as the requester when the request is created', () => {
      const result = new ConnectionService().applyR0Requester(
        r0({ requesterDetails: { client: { clientId: 'css' } } }),
        undefined,
        caller
      );

      expect(result.requesterDetails).toEqual({
        client: { clientId: 'css' },
        requester: { name: 'Updater', email: 'updater@example.com' },
      });
    });

    it('keeps the original requester when a different user updates the request', () => {
      const result = new ConnectionService().applyR0Requester(
        r0({
          requesterDetails: {
            requester: { name: 'Spoofed', email: 'spoofed@example.com' },
          },
        }),
        existing,
        caller
      );

      expect(result.requesterDetails.requester).toEqual({
        name: 'Original',
        email: 'original@example.com',
      });
    });

    it('leaves requesterDetails out of an update that does not send them', () => {
      const input = r0({ isActive: false });

      const result = new ConnectionService().applyR0Requester(
        input,
        existing,
        caller
      );

      expect(result).toBe(input);
      expect(result.requesterDetails).toBeUndefined();
    });

    it('uses the stored policy version when the update omits it', () => {
      const result = new ConnectionService().applyR0Requester(
        r0({ policyVersion: undefined, requesterDetails: {} }),
        existing,
        caller
      );

      expect(result.requesterDetails.requester.email).toBe(
        'original@example.com'
      );
    });

    it('records the caller when the stored request has no requester', () => {
      const result = new ConnectionService().applyR0Requester(
        r0({ requesterDetails: {} }),
        { ...existing, requesterDetails: 'not json' },
        caller
      );

      expect(result.requesterDetails.requester.email).toBe(
        'updater@example.com'
      );
    });

    it('does not change requests for other policy versions', () => {
      const input = r0({
        policyVersion: 'SDX.R1.00',
        requesterDetails: { requester: 'someone@example.com' },
      });

      expect(
        new ConnectionService().applyR0Requester(input, undefined, caller)
      ).toBe(input);
    });
  });

  describe('upsertConnection', () => {
    const context = { createContext: jest.fn(() => ({ noauth: true })) };
    const clientSubsystem = { organization: { name: 'ministry-of-client' } };
    const serviceSpec = {
      environment: 'dev',
      organization: { name: 'ministry-of-service' },
    };
    const input = (overrides = {}) => ({
      clientId: 'LAB.MIN.CLIENT',
      serviceId: 'LAB.MIN.SERVICE.v1',
      ...overrides,
    });

    beforeEach(() => {
      SubsystemService.mockImplementation(() => ({
        findSubsystemByClientId: jest.fn().mockResolvedValue(clientSubsystem),
      }));
      OpenAPISpecService.mockImplementation(() => ({
        findOpenAPISpecByName: jest.fn().mockResolvedValue(serviceSpec),
      }));
      syncRecordsThrowErrors.mockResolvedValue({ status: 200 });
      getRecords.mockResolvedValue([]);
    });

    it('ignores legacy activity while resending the current approval', async () => {
      getRecords.mockResolvedValue([{ id: '1', isApproved: true }]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({ isApproved: true, isActive: false })
      );

      expect(getRecords).toHaveBeenCalledWith(
        { noauth: true },
        'ConnectionRequest',
        'allConnectionRequests',
        [],
        expect.anything()
      );
      expect(syncRecordsThrowErrors).toHaveBeenCalledWith(
        context,
        'ConnectionRequest',
        undefined,
        expect.not.objectContaining({ isApproved: expect.anything() })
      );
      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'isActive'
      );
    });

    it('lets the service organization resend the current approval', async () => {
      getRecords.mockResolvedValue([{ id: '1', isApproved: true }]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({ isApproved: true, isActive: true })
      );

      expect(syncRecordsThrowErrors).toHaveBeenCalled();
    });

    it('rejects an approval change from the client organization', async () => {
      getRecords.mockResolvedValue([{ id: '1', isApproved: false }]);

      await expect(
        new ConnectionService().upsertConnection(
          context,
          'ministry-of-client',
          input({ isApproved: true })
        )
      ).rejects.toThrow('Validation Failed');
      expect(syncRecordsThrowErrors).not.toHaveBeenCalled();
    });

    it('treats isApproved on a new connection as an approval decision', async () => {
      getRecords.mockResolvedValue([]);

      await expect(
        new ConnectionService().upsertConnection(
          context,
          'ministry-of-client',
          input({ isApproved: false })
        )
      ).rejects.toThrow('Validation Failed');
    });

    it('approves and activates in the same service-owner update', async () => {
      getRecords.mockResolvedValue([{ id: '1', isApproved: false }]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({ isApproved: true, isActive: true })
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toMatchObject({
        isApproved: true,
        isActive: true,
      });
    });

    it('stores proposed changes without changing approved or runtime state', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          isApproved: true,
          isActive: true,
          environment: 'dev',
          requesterDetails: JSON.stringify({ scopes: ['read'] }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({
          isApproved: false,
          isActive: false,
          requesterDetails: { scopes: ['read', 'write'] },
        })
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toEqual({
        clientId: 'LAB.MIN.CLIENT',
        serviceId: 'LAB.MIN.SERVICE.v1',
        proposedConfiguration: expect.objectContaining({
          environment: 'dev',
          requesterDetails: { scopes: ['read', 'write'] },
        }),
      });
      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'isActive'
      );
      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'isApproved'
      );
    });

    it('applies a consumer scope revocation without provider approval', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          isApproved: true,
          isActive: true,
          environment: 'dev',
          requesterDetails: JSON.stringify({
            submissionId: 'submission-1',
            scopes: ['read', 'write'],
            requester: { name: 'Original' },
            client: { integrationId: '100', clientId: 'oauth-client' },
            service: { clientId: 'provider', version: '1.0.0' },
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({
          isApproved: false,
          requesterDetails: {
            submissionId: 'submission-2',
            scopes: ['read'],
            requester: { name: 'Updated' },
            client: { integrationId: '100', clientId: 'oauth-client' },
            service: { clientId: 'provider', version: '1.0.0' },
          },
        })
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toEqual({
        clientId: 'LAB.MIN.CLIENT',
        serviceId: 'LAB.MIN.SERVICE.v1',
        requesterDetails: {
          submissionId: 'submission-2',
          scopes: ['read'],
          requester: { name: 'Updated' },
          client: { integrationId: '100', clientId: 'oauth-client' },
          service: { clientId: 'provider', version: '1.0.0' },
        },
        proposedConfiguration: {},
      });
    });

    it('applies removals and retains additions as a proposal', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          isApproved: true,
          isActive: true,
          environment: 'dev',
          requesterDetails: JSON.stringify({
            submissionId: 'submission-1',
            scopes: ['delete', 'read'],
            requester: { name: 'Original' },
            client: { integrationId: '100', clientId: 'oauth-client' },
            service: { clientId: 'provider', version: '1.0.0' },
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({
          isApproved: false,
          requesterDetails: {
            submissionId: 'submission-2',
            scopes: ['read', 'write'],
            requester: { name: 'Updated' },
            client: { integrationId: '100', clientId: 'oauth-client' },
            service: { clientId: 'provider', version: '1.0.0' },
          },
        })
      );

      const saved = syncRecordsThrowErrors.mock.calls[0][3];
      expect(saved.requesterDetails).toEqual({
        submissionId: 'submission-2',
        scopes: ['read'],
        requester: { name: 'Updated' },
        client: { integrationId: '100', clientId: 'oauth-client' },
        service: { clientId: 'provider', version: '1.0.0' },
      });
      expect(saved.proposedConfiguration.requesterDetails).toEqual({
        submissionId: 'submission-2',
        scopes: ['read', 'write'],
        requester: { name: 'Updated' },
        client: { integrationId: '100', clientId: 'oauth-client' },
        service: { clientId: 'provider', version: '1.0.0' },
      });
      expect(saved).not.toHaveProperty('isApproved');
      expect(saved).not.toHaveProperty('isActive');
    });

    it('keeps provider-originated scope removals pending approval', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          isApproved: true,
          isActive: true,
          environment: 'dev',
          requesterDetails: JSON.stringify({
            scopes: ['read', 'write'],
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({
          isApproved: false,
          requesterDetails: { scopes: ['read'] },
        })
      );

      const saved = syncRecordsThrowErrors.mock.calls[0][3];
      expect(saved).not.toHaveProperty('requesterDetails');
      expect(saved.proposedConfiguration.requesterDetails).toEqual({
        scopes: ['read'],
      });
    });

    it('updates an existing proposal without discarding its other proposed fields', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          isApproved: true,
          isActive: true,
          environment: 'dev',
          requesterDetails: JSON.stringify({ scopes: ['read'] }),
          clientResources: JSON.stringify({ comment: 'approved' }),
          proposedConfiguration: JSON.stringify({
            environment: 'dev',
            requesterDetails: { scopes: ['read'] },
            clientResources: { comment: 'pending customization' },
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({
          isApproved: false,
          requesterDetails: { scopes: ['read', 'write'] },
        })
      );

      expect(
        syncRecordsThrowErrors.mock.calls[0][3].proposedConfiguration
      ).toMatchObject({
        requesterDetails: { scopes: ['read', 'write'] },
        clientResources: { comment: 'pending customization' },
      });
    });

    it('ignores a legacy activity field while creating a proposal', async () => {
      getRecords.mockResolvedValue([
        { id: '1', isApproved: true, isActive: true, environment: 'dev' },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-service',
        input({
          isApproved: false,
          isActive: false,
          requesterDetails: { scopes: ['write'] },
        })
      );

      const saved = syncRecordsThrowErrors.mock.calls[0][3];
      expect(saved.proposedConfiguration.requesterDetails).toEqual({
        scopes: ['write'],
      });
      expect(saved).not.toHaveProperty('isActive');
      expect(saved).not.toHaveProperty('isApproved');
    });

    it('passes submitted R1 resources through for provisioner policy evaluation', async () => {
      const managedConsumerToken = { allowedAud: 'stored-audience' };
      const managedConsumerAcl = { allow: ['stored-client'] };
      const managedTokenExchange = { targetPrivacyZoneScope: 'stored-scope' };
      const managedProviderToken = { allowedAud: 'stored-provider' };
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          clientResources: JSON.stringify({
            gatewayPatterns: {
              'sdx-p2p-consumer-access.r1': {},
              'sdx-p2p-consumer.r1': {
                upgrades: {
                  token: managedConsumerToken,
                  acl: managedConsumerAcl,
                  tokenExchange: managedTokenExchange,
                  sign: { value: 'stored' },
                },
              },
            },
          }),
          serviceResources: JSON.stringify({
            gatewayPatterns: {
              'sdx-p2p-provider.r1': {
                upgrades: {
                  token: managedProviderToken,
                  sign: { value: 'stored' },
                },
              },
            },
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({
          isActive: false,
          clientResources: {
            comment: 'updated client setting',
            gatewayPatterns: {
              'sdx-p2p-consumer-access.r1': {
                integrationClientId: 'submitted-client',
              },
              'sdx-p2p-consumer.r1': {
                upgrades: {
                  token: { allowedAud: 'submitted-audience' },
                  acl: { allow: ['submitted-client'] },
                  tokenExchange: managedTokenExchange,
                  sign: { value: 'updated' },
                },
              },
            },
          },
          serviceResources: {
            comment: 'updated service setting',
            gatewayPatterns: {
              'sdx-p2p-provider.r1': {
                upgrades: {
                  token: { allowedAud: 'submitted-provider' },
                  tokenExchange: { clientId: 'submitted-client' },
                  sign: { value: 'updated' },
                },
              },
            },
          },
        })
      );

      const saved = syncRecordsThrowErrors.mock.calls[0][3];
      expect(saved.proposedConfiguration).toMatchObject({
        clientResources: {
          comment: 'updated client setting',
          gatewayPatterns: {
            'sdx-p2p-consumer.r1': {
              upgrades: {
                token: { allowedAud: 'submitted-audience' },
                acl: { allow: ['submitted-client'] },
                tokenExchange: managedTokenExchange,
                sign: { value: 'updated' },
              },
            },
          },
        },
        serviceResources: {
          comment: 'updated service setting',
          gatewayPatterns: {
            'sdx-p2p-provider.r1': {
              upgrades: {
                token: { allowedAud: 'submitted-provider' },
                tokenExchange: { clientId: 'submitted-client' },
                sign: { value: 'updated' },
              },
            },
          },
        },
      });
      expect(
        saved.proposedConfiguration.clientResources.gatewayPatterns[
          'sdx-p2p-consumer-access.r1'
        ]
      ).toHaveProperty('integrationClientId', 'submitted-client');
      expect(
        saved.proposedConfiguration.serviceResources.gatewayPatterns[
          'sdx-p2p-provider.r1'
        ].upgrades
      ).toHaveProperty('tokenExchange', { clientId: 'submitted-client' });
    });

    it.each([undefined, null, false, {}])(
      'passes token exchange customization to policy evaluation (%p)',
      async (tokenExchange) => {
        getRecords.mockResolvedValue([
          {
            id: '1',
            policyVersion: 'SDX.R1.00',
            isApproved: true,
            clientResources: JSON.stringify({
              gatewayPatterns: {
                'sdx-p2p-consumer.r1': {
                  upgrades: { tokenExchange: { clientId: 'managed-client' } },
                },
              },
            }),
          },
        ]);
        const clientResources = {
          gatewayPatterns: {
            'sdx-p2p-consumer.r1': {
              upgrades: tokenExchange === undefined ? {} : { tokenExchange },
            },
          },
        };
        await new ConnectionService().upsertConnection(
          context,
          'ministry-of-client',
          input({ clientResources })
        );
        expect(
          syncRecordsThrowErrors.mock.calls[0][3].proposedConfiguration
            .clientResources
        ).toEqual(clientResources);
      }
    );

    it('passes an explicit token exchange deletion through with sibling upgrades intact', async () => {
      const storedUpgrades = {
        token: { allowedAud: 'managed-audience' },
        acl: { allow: ['managed-client'] },
        tokenExchange: { clientId: 'managed-client' },
        sign: { value: 'custom-signing' },
      };
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          isApproved: true,
          clientResources: JSON.stringify({
            gatewayPatterns: {
              'sdx-p2p-consumer.r1': {
                upgrades: storedUpgrades,
              },
            },
          }),
        },
      ]);
      const clientResources = {
        gatewayPatterns: {
          'sdx-p2p-consumer.r1': {
            upgrades: { ...storedUpgrades },
          },
        },
      };
      delete clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades
        .tokenExchange;

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({ clientResources })
      );

      const submittedUpgrades =
        syncRecordsThrowErrors.mock.calls[0][3].proposedConfiguration
          .clientResources.gatewayPatterns['sdx-p2p-consumer.r1'].upgrades;
      expect(submittedUpgrades).toEqual({
        token: storedUpgrades.token,
        acl: storedUpgrades.acl,
        sign: storedUpgrades.sign,
      });
      expect(submittedUpgrades).not.toHaveProperty('tokenExchange');
    });

    it('keeps null resources unchanged on an existing R1 connection', async () => {
      getRecords.mockResolvedValue([
        {
          id: '1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          clientResources: JSON.stringify({
            gatewayPatterns: {
              'sdx-p2p-consumer.r1': {
                upgrades: { sign: { value: 'stored' } },
              },
            },
          }),
          serviceResources: JSON.stringify({
            gatewayPatterns: {
              'sdx-p2p-provider.r1': {
                upgrades: { sign: { value: 'stored' } },
              },
            },
          }),
        },
      ]);

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({
          isActive: false,
          clientResources: null,
          serviceResources: null,
        })
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'proposedConfiguration'
      );
      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'isActive'
      );
    });

    it('keeps generated resources when creating an R1 connection', async () => {
      const clientResources = { generated: 'client value' };
      const serviceResources = { generated: 'service value' };

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({
          policyVersion: 'SDX.R1.00',
          clientResources,
          serviceResources,
        })
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toEqual(
        expect.objectContaining({ clientResources, serviceResources })
      );
    });

    it('stores R0 resource customization as a proposal', async () => {
      getRecords.mockResolvedValue([
        { id: '1', policyVersion: 'SDX.R0.00', isApproved: true },
      ]);
      const clientResources = { customized: 'client value' };
      const serviceResources = { customized: 'service value' };

      await new ConnectionService().upsertConnection(
        context,
        'ministry-of-client',
        input({ clientResources, serviceResources })
      );

      expect(
        syncRecordsThrowErrors.mock.calls[0][3].proposedConfiguration
      ).toEqual(expect.objectContaining({ clientResources, serviceResources }));
    });
  });

  describe('proposal decisions', () => {
    const context = { createContext: jest.fn(() => ({ noauth: true })) };
    const proposal = {
      requesterDetails: { scopes: ['read', 'write'] },
      environment: 'dev',
    };

    beforeEach(() => {
      OpenAPISpecService.mockImplementation(() => ({
        findOpenAPISpecByName: jest.fn().mockResolvedValue({
          organization: { name: 'ministry-of-service' },
        }),
      }));
      getRecords.mockResolvedValue([
        {
          id: '1',
          clientId: 'LAB.MIN.CLIENT',
          serviceId: 'LAB.MIN.SERVICE.v1',
          isApproved: true,
          isActive: true,
          proposedConfiguration: JSON.stringify(proposal),
        },
      ]);
      syncRecordsThrowErrors.mockResolvedValue({ status: 200 });
    });

    it('promotes approved proposed configuration without changing activity', async () => {
      await new ConnectionService().decideProposedConfiguration(
        context,
        'ministry-of-service',
        'LAB.MIN.CLIENT',
        'LAB.MIN.SERVICE.v1',
        true
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toEqual({
        clientId: 'LAB.MIN.CLIENT',
        serviceId: 'LAB.MIN.SERVICE.v1',
        proposedConfiguration: {},
        requesterDetails: { scopes: ['read', 'write'] },
        environment: 'dev',
        isApproved: true,
      });
      expect(syncRecordsThrowErrors.mock.calls[0][3]).not.toHaveProperty(
        'isActive'
      );
    });

    it('rejects only the proposal and preserves the approved connection', async () => {
      await new ConnectionService().decideProposedConfiguration(
        context,
        'ministry-of-service',
        'LAB.MIN.CLIENT',
        'LAB.MIN.SERVICE.v1',
        false
      );

      expect(syncRecordsThrowErrors.mock.calls[0][3]).toEqual({
        clientId: 'LAB.MIN.CLIENT',
        serviceId: 'LAB.MIN.SERVICE.v1',
        proposedConfiguration: {},
      });
    });
  });

  describe('lifecycleConnection', () => {
    const context = { createContext: jest.fn(() => ({ noauth: true })) };
    const active = {
      id: '123',
      clientId: 'LAB.MIN.CLIENT',
      serviceId: 'LAB.MIN.SERVICE.v1',
      environment: 'dev',
      isApproved: true,
      isActive: true,
      provisionerStatus: JSON.stringify({
        status: 'provisioned',
        operation: 'provision',
      }),
      lifecycleIntent: '{}',
    };
    const clientSubsystem = {
      namespace: 'client-gateway',
      organization: { name: 'ministry-of-client' },
    };
    const serviceSpec = {
      organization: { name: 'ministry-of-service' },
      subsystem: {
        namespace: 'service-gateway',
        organization: { name: 'ministry-of-service' },
      },
    };

    beforeEach(() => {
      SubsystemService.mockImplementation(() => ({
        findSubsystemByClientId: jest.fn().mockResolvedValue(clientSubsystem),
      }));
      OpenAPISpecService.mockImplementation(() => ({
        findOpenAPISpecByName: jest.fn().mockResolvedValue(serviceSpec),
      }));
      syncRecordsThrowErrors.mockResolvedValue({ status: 200 });
    });

    it('orchestrates revoke through cleanup verification and record deletion', async () => {
      const service = new ConnectionService();
      const deprovisioned = {
        ...active,
        isActive: false,
        provisionerStatus: JSON.stringify({
          status: 'deprovisioned',
          operation: 'deprovision',
        }),
      };
      service.getConnectionById = jest
        .fn()
        .mockResolvedValueOnce(active)
        .mockResolvedValueOnce(deprovisioned);
      service.getConnectionDeleteStatus = jest.fn().mockResolvedValue({
        clientTag: 'client-tag',
        serviceTag: 'service-tag',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.deleteConnection = jest
        .fn()
        .mockResolvedValue({ status: 200, result: 'deleted', id: '123' });

      await expect(
        service.revokeConnection(context, 'ministry-of-client', '123')
      ).resolves.toMatchObject({ result: 'deleted' });

      const deprovision = syncRecordsThrowErrors.mock.calls[0][3];
      const finish = syncRecordsThrowErrors.mock.calls[1][3];
      expect(deprovision).toMatchObject({
        isActive: false,
        lifecycleIntent: {
          action: 'revoke',
          phase: 'deprovision',
        },
      });
      expect(finish).toMatchObject({
        lifecycleIntent: {
          action: 'revoke',
          operationId: deprovision.lifecycleIntent.operationId,
          phase: 'delete',
        },
      });
      expect(service.deleteConnection).toHaveBeenCalledWith(
        context,
        'ministry-of-client',
        '123',
        true
      );
      const activities = recordActivityWithBlob.mock.calls.map((call) => ({
        action: call[1],
        result: call[5],
        ...call[7],
      }));
      expect(activities).toEqual([
        expect.objectContaining({
          action: 'revoke',
          phase: 'deprovision',
          result: 'pending',
        }),
        expect.objectContaining({
          action: 'revoke',
          phase: 'delete',
          result: 'success',
        }),
      ]);
      expect(
        new Set(activities.map(({ operationId }) => operationId)).size
      ).toBe(1);
    });

    it('reports a retryable cleanup failure without deleting the record', async () => {
      const service = new ConnectionService();
      service.getConnectionById = jest
        .fn()
        .mockResolvedValueOnce(active)
        .mockResolvedValueOnce({
          ...active,
          isActive: false,
          provisionerStatus: JSON.stringify({
            status: 'failed',
            operation: 'deprovision',
          }),
        });
      service.deleteConnection = jest.fn();

      await expect(
        service.revokeConnection(context, 'ministry-of-client', '123')
      ).rejects.toMatchObject({
        fields: {
          action: {
            message:
              'Revoke failed while removing access configuration. Access may be partially removed. Retry revoke.',
          },
        },
      });
      expect(service.deleteConnection).not.toHaveBeenCalled();
    });

    it('starts a fresh deprovision operation when retrying an inactive failed revoke', async () => {
      const service = new ConnectionService();
      const failed = {
        ...active,
        isActive: false,
        lifecycleIntent: JSON.stringify({
          action: 'revoke',
          operationId: 'operation-1',
          phase: 'deprovision',
        }),
        provisionerStatus: JSON.stringify({
          status: 'failed',
          operation: 'deprovision',
          operationId: 'operation-1',
        }),
      };
      service.getConnectionById = jest
        .fn()
        .mockResolvedValueOnce(failed)
        .mockResolvedValueOnce({
          ...failed,
          provisionerStatus: JSON.stringify({ status: 'deprovisioned' }),
        });
      service.getConnectionDeleteStatus = jest.fn().mockResolvedValue({
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.deleteConnection = jest
        .fn()
        .mockResolvedValue({ result: 'deleted' });

      await service.lifecycleConnection(context, 'ministry-of-client', '123', {
        action: 'retry',
      });

      const [cleanup, finish] = syncRecordsThrowErrors.mock.calls.map(
        (call) => call[3].lifecycleIntent
      );
      expect(cleanup).toEqual({
        action: 'revoke',
        operationId: expect.any(String),
        phase: 'deprovision',
      });
      expect(cleanup.operationId).not.toBe('operation-1');
      expect(finish).toEqual({ ...cleanup, phase: 'delete' });
    });

    it('reports final deletion failure and lets retry resume at delete', async () => {
      const service = new ConnectionService();
      const readyToDelete = {
        ...active,
        isActive: false,
        provisionerStatus: JSON.stringify({
          status: 'deprovisioned',
          operation: 'deprovision',
        }),
        lifecycleIntent: JSON.stringify({
          action: 'revoke',
          operationId: 'operation-1',
          phase: 'delete',
        }),
      };
      service.getConnectionById = jest.fn().mockResolvedValue(readyToDelete);
      service.getConnectionDeleteStatus = jest.fn().mockResolvedValue({
        clientTag: 'client-tag',
        serviceTag: 'service-tag',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.deleteConnection = jest
        .fn()
        .mockRejectedValue(new Error('database unavailable'));

      await expect(
        service.lifecycleConnection(context, 'ministry-of-client', '123', {
          action: 'retry',
        })
      ).rejects.toMatchObject({
        fields: {
          action: {
            message:
              'Access has been removed, but the connection record could not be deleted. The client no longer has access. Retry revoke to finish.',
          },
        },
      });
      expect(syncRecordsThrowErrors.mock.calls[0][3]).toMatchObject({
        lifecycleIntent: {
          action: 'revoke',
          operationId: 'operation-1',
          phase: 'delete',
        },
      });
    });

    it('treats retrying an already deleted revoke as successful', async () => {
      const service = new ConnectionService();
      service.getConnectionById = jest
        .fn()
        .mockRejectedValue(new Error('Connection request not found'));

      await expect(
        service.lifecycleConnection(context, 'ministry-of-client', '123', {
          action: 'retry',
        })
      ).resolves.toEqual({
        status: 200,
        result: 'already-revoked',
        id: '123',
      });
    });

    it('does not treat a connection lookup failure as an already completed revoke', async () => {
      const service = new ConnectionService();
      service.getConnectionById = jest
        .fn()
        .mockRejectedValue(new Error('database unavailable'));

      await expect(
        service.lifecycleConnection(context, 'ministry-of-client', '123', {
          action: 'retry',
        })
      ).rejects.toThrow('database unavailable');
    });
  });

  describe('buildConnectionConfigTags', () => {
    it('builds client and service Kong config tags for a connection request', () => {
      const service = new ConnectionService();

      const result = service.buildConnectionConfigTags(
        {
          id: '123',
        },
        {
          namespace: 'sdx-client-gateway',
        },
        {
          subsystem: {
            namespace: 'sdx-service-gateway',
          },
        }
      );

      expect(result).toEqual({
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
      });
    });

    it('throws when the client subsystem gateway is missing', () => {
      const service = new ConnectionService();

      expect(() =>
        service.buildConnectionConfigTags(
          {
            id: '123',
          },
          {},
          {
            subsystem: {
              namespace: 'sdx-service-gateway',
            },
          }
        )
      ).toThrow('Client subsystem gateway not found');
    });

    it('throws when the service subsystem gateway is missing', () => {
      const service = new ConnectionService();

      expect(() =>
        service.buildConnectionConfigTags(
          {
            id: '123',
          },
          {
            namespace: 'sdx-client-gateway',
          },
          {
            subsystem: {},
          }
        )
      ).toThrow('Service subsystem gateway not found');
    });
  });

  describe('deleteConnection', () => {
    const context = {};
    const connection = {
      id: '123',
      clientId: 'LAB.MIN.CITZ.MY-SUBSYSTEM',
      serviceId: 'LAB.MIN.CITZ.SERVICE-A.v1',
      isApproved: true,
      isActive: false,
      provisionerStatus: JSON.stringify({ status: 'deprovisioned' }),
    };
    const clientSubsystem = {
      namespace: 'sdx-client-gateway',
      organization: {
        name: 'ministry-of-citz',
      },
    };
    const serviceSpec = {
      subsystem: {
        namespace: 'sdx-service-gateway',
      },
      organization: {
        name: 'ministry-of-citz',
      },
    };

    const setupDeleteConnection = (service, status) => {
      service.getConnectionById = jest.fn().mockResolvedValue(connection);
      service.getConnectionDeleteStatus = jest.fn().mockResolvedValue(status);

      SubsystemService.mockImplementation(() => ({
        findSubsystemByClientId: jest.fn().mockResolvedValue(clientSubsystem),
      }));

      OpenAPISpecService.mockImplementation(() => ({
        findOpenAPISpecByName: jest.fn().mockResolvedValue(serviceSpec),
      }));
    };

    it('requires the explicit revoke action for an approved connection', async () => {
      const service = new ConnectionService();
      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123')
      ).rejects.toMatchObject({
        fields: {
          action: {
            message:
              'Use DELETE with action=revoke to revoke an approved connection',
          },
        },
      });
      expect(service.getConnectionDeleteStatus).not.toHaveBeenCalled();
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('rejects revocation while an approved connection is active', async () => {
      const service = new ConnectionService();
      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.getConnectionById.mockResolvedValue({
        ...connection,
        isActive: true,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123', true)
      ).rejects.toMatchObject({
        fields: {
          isActive: {
            message:
              'Cannot revoke an active connection. Deactivate it and wait for access configuration removal to finish.',
          },
        },
      });
      expect(service.getConnectionDeleteStatus).not.toHaveBeenCalled();
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('rejects deleting an active connection while changes await re-approval', async () => {
      const service = new ConnectionService();
      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.getConnectionById.mockResolvedValue({
        ...connection,
        isApproved: false,
        isActive: true,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123')
      ).rejects.toMatchObject({
        fields: {
          isActive: {
            message:
              'Cannot reject changes by deleting an active connection. Existing access must be preserved; revoke the connection separately.',
          },
        },
      });
      expect(service.getConnectionDeleteStatus).not.toHaveBeenCalled();
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('rejects revocation until an approved connection is deprovisioned', async () => {
      const service = new ConnectionService();
      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.getConnectionById.mockResolvedValue({
        ...connection,
        provisionerStatus: JSON.stringify({ status: 'deprovisioning' }),
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123', true)
      ).rejects.toMatchObject({
        fields: {
          provisionerStatus: {
            message:
              'Cannot revoke this connection until its access configuration has been removed. Deactivate it and wait for access configuration removal to finish.',
          },
        },
      });
      expect(service.getConnectionDeleteStatus).not.toHaveBeenCalled();
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('allows an unapproved pending request to be cancelled without a provisioner status', async () => {
      const service = new ConnectionService();
      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });
      service.getConnectionById.mockResolvedValue({
        ...connection,
        isApproved: false,
        provisionerStatus: '{}',
      });
      deleteRecordByInternalIdThrowErrors.mockResolvedValue({
        status: 200,
        result: 'deleted',
        id: '123',
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123')
      ).resolves.toMatchObject({ result: 'deleted' });
    });

    it('deletes the connection request when client and service gateway config are removed', async () => {
      const service = new ConnectionService();

      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 0,
      });

      deleteRecordByInternalIdThrowErrors.mockResolvedValue({
        status: 200,
        result: 'deleted',
        id: '123',
        childResults: [],
      });

      const result = await service.deleteConnection(
        context,
        'ministry-of-citz',
        '123',
        true
      );

      expect(service.getConnectionById).toHaveBeenCalledWith(context, '123');
      expect(service.getConnectionDeleteStatus).toHaveBeenCalledWith(
        connection,
        clientSubsystem,
        serviceSpec
      );
      expect(deleteRecordByInternalIdThrowErrors).toHaveBeenCalledWith(
        context,
        'ConnectionRequest',
        '123'
      );
      expect(result).toEqual({
        status: 200,
        result: 'deleted',
        id: '123',
        childResults: [],
      });
    });

    it('rejects delete when client gateway config still exists', async () => {
      const service = new ConnectionService();

      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 1,
        serviceConfigCount: 0,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123', true)
      ).rejects.toThrow(
        'Connection request cannot be deleted because client gateway configuration still exists for tag ns.sdx-client-gateway.123.c'
      );
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('rejects delete when service gateway config still exists', async () => {
      const service = new ConnectionService();

      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 0,
        serviceConfigCount: 1,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123', true)
      ).rejects.toThrow(
        'Connection request cannot be deleted because service gateway configuration still exists for tag ns.sdx-service-gateway.123.p'
      );
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });

    it('rejects delete with both tags when client and service gateway config still exist', async () => {
      const service = new ConnectionService();

      setupDeleteConnection(service, {
        clientTag: 'ns.sdx-client-gateway.123.c',
        serviceTag: 'ns.sdx-service-gateway.123.p',
        clientConfigCount: 1,
        serviceConfigCount: 1,
      });

      await expect(
        service.deleteConnection(context, 'ministry-of-citz', '123', true)
      ).rejects.toThrow(
        'Connection request cannot be deleted because client gateway configuration still exists for tag ns.sdx-client-gateway.123.c and service gateway configuration still exists for tag ns.sdx-service-gateway.123.p'
      );
      expect(deleteRecordByInternalIdThrowErrors).not.toHaveBeenCalled();
    });
  });
});
