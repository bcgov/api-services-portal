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
