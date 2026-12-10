const mockDelAllConsumerLabels = jest.fn();
const mockDeleteGatewayConsumerPlugins = jest.fn();

jest.mock('../../authz/enforcement', () => ({ EnforcementPoint: {} }));
jest.mock('../../services/keystone/labels', () => ({
  delAllConsumerLabels: (...args) => mockDelAllConsumerLabels(...args),
}));
jest.mock('../../services/workflow', () => ({
  DeleteGatewayConsumerPlugins: (...args) =>
    mockDeleteGatewayConsumerPlugins(...args),
}));

const config = require('../../lists/GatewayConsumer');

describe('GatewayConsumer beforeDelete', () => {
  const adminContext = { admin: true };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deletes the consumer labels and plugins', async () => {
    const context = {
      authedItem: { namespace: 'ns-1' },
      createContext: jest.fn(() => adminContext),
    };

    await config.hooks.beforeDelete({
      existingItem: { id: 'c-1' },
      context,
    });

    expect(mockDelAllConsumerLabels).toHaveBeenCalledWith(
      context,
      'ns-1',
      'c-1'
    );
    expect(context.createContext).toHaveBeenCalledWith({
      skipAccessControl: true,
    });
    expect(mockDeleteGatewayConsumerPlugins).toHaveBeenCalledWith(
      adminContext,
      'c-1'
    );
    // plugins first, so a failed plugin delete leaves the labels in place
    expect(
      mockDeleteGatewayConsumerPlugins.mock.invocationCallOrder[0]
    ).toBeLessThan(mockDelAllConsumerLabels.mock.invocationCallOrder[0]);
  });

  it('stops the delete and keeps the labels when the plugins cannot be deleted', async () => {
    const context = {
      authedItem: { namespace: 'ns-1' },
      createContext: jest.fn(() => adminContext),
    };
    mockDeleteGatewayConsumerPlugins.mockRejectedValueOnce(
      new Error('Failed to delete the plugins of consumer c-1')
    );

    await expect(
      config.hooks.beforeDelete({
        existingItem: { id: 'c-1' },
        context,
      })
    ).rejects.toThrow('Failed to delete the plugins of consumer c-1');

    expect(mockDelAllConsumerLabels).not.toHaveBeenCalled();
  });

  it('deletes the plugins when there is no namespace, e.g. from the feeder', async () => {
    const context = {
      authedItem: { name: 'Feeder Bot' },
      createContext: jest.fn(() => adminContext),
    };

    await config.hooks.beforeDelete({
      existingItem: { id: 'c-1' },
      context,
    });

    expect(mockDelAllConsumerLabels).not.toHaveBeenCalled();
    expect(mockDeleteGatewayConsumerPlugins).toHaveBeenCalledWith(
      adminContext,
      'c-1'
    );
  });
});
