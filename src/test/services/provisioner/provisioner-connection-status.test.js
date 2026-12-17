jest.mock('node-fetch', () => ({
  __esModule: true,
  default: jest.fn(),
}));

const fetch = require('node-fetch').default;
const { ProvisionerService } = require('../../../services/provisioner');

describe('ProvisionerService connection lifecycle events', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ applied: 1, failed: 0, results: [] }),
    });
  });

  it('validates a connection synchronously without lifecycle metadata', async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ valid: true }),
    });
    const provisioner = new ProvisionerService('http://provisioner/v1');

    await expect(
      provisioner.validateConnectionRequest({
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: JSON.stringify({ scopes: ['read'] }),
        clientResources: JSON.stringify({ client: true }),
        serviceResources: JSON.stringify({ service: true }),
        provisionerStatus: JSON.stringify({ operationId: 'operation-1' }),
        lifecycleIntent: JSON.stringify({ action: 'activate' }),
      })
    ).resolves.toEqual({ valid: true });

    expect(fetch).toHaveBeenCalledWith(
      'http://provisioner/v1/connections/validate',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: 'client-1',
          serviceId: 'service-1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          requesterDetails: { scopes: ['read'] },
          clientResources: { client: true },
          serviceResources: { service: true },
          operationId: 'operation-1',
          lifecycleAction: 'activate',
        }),
        signal: expect.anything(),
      })
    );
  });

  it('aborts connection validation after the configured timeout', async () => {
    jest.useFakeTimers();
    process.env.PROVISIONER_VALIDATION_TIMEOUT_MS = '25';
    try {
      fetch.mockImplementationOnce((_url, options) => {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
      });
      const provisioner = new ProvisionerService('http://provisioner/v1');
      const validation = provisioner.validateConnectionRequest({
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: '{}',
        clientResources: '{}',
        serviceResources: '{}',
      });

      jest.advanceTimersByTime(25);

      await expect(validation).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      delete process.env.PROVISIONER_VALIDATION_TIMEOUT_MS;
      jest.useRealTimers();
    }
  });

  it('sends the persisted lifecycle operation id to the provisioner', async () => {
    const provisioner = new ProvisionerService('http://provisioner/v1');

    await provisioner.postConnectionRequestChangeEvent(
      {
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: '{}',
        clientResources: '{}',
        serviceResources: '{}',
        provisionerStatus: JSON.stringify({
          status: 'pending',
          operation: 'provision',
          operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
        }),
      },
      'apply'
    );

    expect(fetch).toHaveBeenCalledWith(
      'http://provisioner/v1/connections/connection-1?action=apply',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          clientId: 'client-1',
          serviceId: 'service-1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          requesterDetails: {},
          clientResources: {},
          serviceResources: {},
          operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
        }),
      })
    );
  });

  it('accepts an already parsed lifecycle status from Keystone', async () => {
    const provisioner = new ProvisionerService('http://provisioner/v1');

    await provisioner.postConnectionRequestChangeEvent(
      {
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: '{}',
        clientResources: '{}',
        serviceResources: '{}',
        provisionerStatus: {
          status: 'deprovisioning',
          operation: 'deprovision',
          operationId: 'ca5019b2-b8d1-4362-846b-276b063f94c4',
        },
      },
      'apply'
    );

    const request = fetch.mock.calls[0][1];
    expect(JSON.parse(request.body).operationId).toBe(
      'ca5019b2-b8d1-4362-846b-276b063f94c4'
    );
  });
  it('waits for the provisioner response when revoke orchestration requires it', async () => {
    let release;
    fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              ok: true,
              json: async () => ({ applied: 1, failed: 0, results: [] }),
            });
        })
    );
    const provisioner = new ProvisionerService('http://provisioner/v1');
    let settled = false;
    const request = provisioner
      .postConnectionRequestChangeEvent(
        {
          id: 'connection-1',
          clientId: 'client-1',
          serviceId: 'service-1',
          policyVersion: 'SDX.R1.00',
          environment: 'dev',
          isApproved: true,
          requesterDetails: '{}',
          clientResources: '{}',
          serviceResources: '{}',
          provisionerStatus: JSON.stringify({
            status: 'deprovisioning',
            operation: 'deprovision',
            operationId: 'operation-1',
          }),
        },
        'delete',
        true
      )
      .then(() => {
        settled = true;
      });

    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await request;
    expect(settled).toBe(true);
  });

  it('invokes the failure handler when dispatch does not reach the provisioner', async () => {
    const error = new Error('offline');
    fetch.mockRejectedValue(error);
    const onFailure = jest.fn().mockResolvedValue(undefined);
    const provisioner = new ProvisionerService('http://provisioner/v1');

    await provisioner.postConnectionRequestChangeEvent(
      {
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: '{}',
        clientResources: '{}',
        serviceResources: '{}',
        provisionerStatus: JSON.stringify({
          status: 'pending',
          operation: 'provision',
          operationId: 'operation-1',
        }),
      },
      'apply',
      true,
      onFailure
    );

    expect(onFailure).toHaveBeenCalledWith(error);
  });

  it('invokes the failure handler when payload preparation fails', async () => {
    const onFailure = jest.fn().mockResolvedValue(undefined);
    const provisioner = new ProvisionerService('http://provisioner/v1');

    await provisioner.postConnectionRequestChangeEvent(
      {
        id: 'connection-1',
        clientId: 'client-1',
        serviceId: 'service-1',
        policyVersion: 'SDX.R1.00',
        environment: 'dev',
        isApproved: true,
        requesterDetails: '{invalid-json',
        clientResources: '{}',
        serviceResources: '{}',
        provisionerStatus: JSON.stringify({
          status: 'pending',
          operation: 'provision',
          operationId: 'operation-1',
        }),
      },
      'apply',
      true,
      onFailure
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith(expect.any(SyntaxError));
  });
});
