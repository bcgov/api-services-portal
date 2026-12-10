import {
  DeleteGatewayConfig,
  DeleteGatewayConsumerPlugins,
} from '../../../services/workflow/delete-gateway-config';

/** A Keystone context that answers queries from `data` and records deletes. */
function fakeContext(data) {
  const deletes = [];
  const context = {
    deletes,
    executeGraphQL: jest.fn(async ({ query, variables }) => {
      const del = query.match(/delete(\w+)s\(ids/);
      if (del) {
        deletes.push({ entity: del[1], ids: variables.ids });
        return {
          data: { [`delete${del[1]}s`]: variables.ids.map((id) => ({ id })) },
        };
      }
      const list = query.match(/(all\w+)\(where/)[1];
      return { data: { [list]: data[list] ?? [] } };
    }),
  };
  return context;
}

describe('DeleteGatewayConsumerPlugins', () => {
  it('deletes every plugin of the consumer', async () => {
    const context = fakeContext({
      allGatewayConsumers: [
        { id: 'c-1', plugins: [{ id: 'p-rate-limit' }, { id: 'p-acl' }] },
      ],
    });

    await DeleteGatewayConsumerPlugins(context, 'c-1');

    expect(context.executeGraphQL.mock.calls[0][0].variables).toEqual({
      id: 'c-1',
    });
    expect(context.deletes).toEqual([
      { entity: 'GatewayPlugin', ids: ['p-rate-limit', 'p-acl'] },
    ]);
  });

  it('deletes nothing when the consumer has no plugins', async () => {
    const context = fakeContext({
      allGatewayConsumers: [{ id: 'c-1', plugins: [] }],
    });

    await DeleteGatewayConsumerPlugins(context, 'c-1');

    expect(context.deletes).toEqual([]);
  });

  it('deletes nothing when the consumer is already gone', async () => {
    const context = fakeContext({ allGatewayConsumers: [] });

    await DeleteGatewayConsumerPlugins(context, 'c-1');

    expect(context.deletes).toEqual([]);
  });

  it('throws when the plugins cannot be deleted', async () => {
    const context = fakeContext({
      allGatewayConsumers: [{ id: 'c-1', plugins: [{ id: 'p-1' }] }],
    });
    context.executeGraphQL.mockImplementationOnce(async () => ({
      data: { allGatewayConsumers: [{ id: 'c-1', plugins: [{ id: 'p-1' }] }] },
    }));
    context.executeGraphQL.mockImplementationOnce(async () => ({
      errors: [{ message: 'boom' }],
    }));

    await expect(DeleteGatewayConsumerPlugins(context, 'c-1')).rejects.toThrow(
      'Failed to delete the plugins of consumer c-1'
    );
  });
});

describe('DeleteGatewayConfig', () => {
  it('deletes the routes and plugins of a service, and its consumer controls', async () => {
    const context = fakeContext({
      allGatewayServices: [
        { id: 's-1', routes: [{ id: 'r-1' }], plugins: [{ id: 'p-svc' }] },
      ],
      allGatewayPlugins: [{ id: 'p-consumer-control' }],
    });

    await DeleteGatewayConfig(context, 'delete', { service: 's-1' });

    expect(context.deletes).toEqual([
      { entity: 'GatewayRoute', ids: ['r-1'] },
      { entity: 'GatewayPlugin', ids: ['p-svc'] },
      { entity: 'GatewayPlugin', ids: ['p-consumer-control'] },
    ]);
  });
});
