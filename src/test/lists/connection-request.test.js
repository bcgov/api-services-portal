jest.mock('../../authz/enforcement', () => ({
  FieldEnforcementPoint: {},
  EnforcementPoint: {},
}));

jest.mock(
  '../../services/notification/connection-request-notification.service',
  () => ({
    ConnectionRequestNotificationService: jest.fn(),
  })
);

jest.mock('../../services/provisioner/provisioner-service', () => ({
  ProvisionerService: jest.fn(),
}));

const config = require('../../lists/ConnectionRequest');
const {
  ProvisionerService,
} = require('../../services/provisioner/provisioner-service');
const { IssuerMisconfigError } = require('../../services/issuerMisconfigError');

describe('ConnectionRequest lifecycle guardrails', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('validates a proposed configuration before it is saved', async () => {
    const validateConnectionRequest = jest.fn().mockResolvedValue({
      valid: true,
    });
    ProvisionerService.mockImplementation(() => ({
      validateConnectionRequest,
    }));
    const addValidationError = jest.fn();
    const proposedConfiguration = JSON.stringify({
      clientResources: {
        gatewayPatterns: {
          'sdx-p2p-consumer.r1': { upgrades: {} },
        },
      },
    });

    await config.hooks.validateInput({
      operation: 'update',
      existingItem: {
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: JSON.stringify({ scopes: ['read'] }),
        clientResources: JSON.stringify({ approved: 'client' }),
        serviceResources: JSON.stringify({ approved: 'service' }),
      },
      originalInput: { proposedConfiguration },
      resolvedData: { proposedConfiguration },
      addValidationError,
    });

    expect(validateConnectionRequest).toHaveBeenCalledWith({
      clientId: 'client-1',
      serviceId: 'service-1',
      policyVersion: 'SDX.R1.00',
      environment: 'dev',
      isApproved: true,
      requesterDetails: { scopes: ['read'] },
      clientResources: {
        gatewayPatterns: {
          'sdx-p2p-consumer.r1': { upgrades: {} },
        },
      },
      serviceResources: { approved: 'service' },
    });
    expect(addValidationError).not.toHaveBeenCalled();
  });

  it('returns the provisioner policy rejection as the caller-facing error', async () => {
    const policyError = new IssuerMisconfigError({
      reason: 'Bad request',
      description:
        "Connection request change not allowed by 'SDX.R1.00' policy Cedar diagnostics: {\"decision\":\"deny\",\"reason\":[\"required-token-exchange\"],\"errors\":[]}",
      status: '400 Bad Request',
      statusCode: 400,
    });
    ProvisionerService.mockImplementation(() => ({
      validateConnectionRequest: jest.fn().mockRejectedValue(policyError),
    }));
    const addValidationError = jest.fn();

    await expect(
      config.hooks.validateInput({
        operation: 'update',
        existingItem: {
          clientId: 'client-1',
          serviceId: 'service-1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          requesterDetails: '{}',
          clientResources: '{}',
          serviceResources: '{}',
        },
        originalInput: { isActive: true },
        resolvedData: { isActive: true },
        addValidationError,
      })
    ).rejects.toThrow(
      "Connection policy validation failed: [400] Connection request change not allowed by 'SDX.R1.00' policy Cedar diagnostics: {\"decision\":\"deny\",\"reason\":[\"required-token-exchange\"],\"errors\":[]}"
    );
    expect(addValidationError).not.toHaveBeenCalled();
  });

  it('requires explicit lifecycle actions for activity changes', async () => {
    await expect(
      config.hooks.resolveInput({
        operation: 'update',
        existingItem: { isApproved: true, isActive: true },
        originalInput: { isApproved: false, isActive: false },
        resolvedData: { isApproved: false, isActive: false },
      })
    ).rejects.toThrow(
      'Use the explicit Activate, Deactivate, Retry, or Revoke connection action to change runtime access.'
    );
  });

  it('allows re-approval to be requested without changing activity', async () => {
    const resolvedData = { isApproved: false };

    await expect(
      config.hooks.resolveInput({
        operation: 'update',
        existingItem: { isApproved: true, isActive: true },
        originalInput: { isApproved: false },
        resolvedData,
      })
    ).resolves.toBe(resolvedData);
  });

  it('uses the shared lifecycle policy to reject actions while an operation is running', async () => {
    const intent = JSON.stringify({
      action: 'deactivate',
      operationId: 'operation-2',
      phase: 'deprovision',
    });
    await expect(
      config.hooks.resolveInput({
        operation: 'update',
        existingItem: {
          isApproved: true,
          isActive: true,
          lifecycleIntent: '{}',
          provisionerStatus: JSON.stringify({ status: 'pending' }),
        },
        originalInput: {
          isActive: false,
          lifecycleIntent: intent,
        },
        resolvedData: {
          isActive: false,
          lifecycleIntent: intent,
        },
      })
    ).rejects.toThrow(
      'Wait for the current connection lifecycle operation to finish.'
    );
  });

  it('rejects deleting an active connection while changes await re-approval', async () => {
    await expect(
      config.hooks.beforeDelete({
        existingItem: { isApproved: false, isActive: true },
      })
    ).rejects.toThrow(
      'Cannot reject changes by deleting an active connection. Existing access must be preserved; revoke the connection separately.'
    );
  });
});
