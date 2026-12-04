import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import type { Services } from '../services/index.js';
import type { TResourceResult } from '../schemas/resources.js';
import { resourceSchemas } from '../schemas/resources.js';
import errorHandler from '../plugins/error-handler.js';
import { registerResourcesRoutes } from '../routes/connections.js';
import { ConnectionsController } from './connections-controller.js';

const connectionRequest = {
  clientId: 'client-1',
  serviceId: 'service-1',
  environment: 'dev',
  policyVersion: 'SDX.R1.00',
  requesterDetails: {},
  clientResources: {},
  serviceResources: {},
  operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
};

const service = {
  name: 'service-1',
  title: 'Service 1',
  version: '1.0.0',
  description: 'Test service',
  environment: 'dev',
  operations: [],
  integrationClientIds: [],
  subsystem: {
    name: 'subsystem-1',
    clientId: 'provider-client',
    integrationClientIds: [],
    organization: { name: 'service-org' },
  },
};

function setup(
  options: {
    results?: TResourceResult[] | (() => TResourceResult[]);
    provisioningError?: Error;
    catalogError?: Error;
    logger?: FastifyBaseLogger;
  } = {}
) {
  const statusUpdates: any[] = [];
  const activity: any[] = [];
  const dispatches: any[] = [];
  const policyRequests: any[] = [];
  const services = {
    sdxMember: {
      getSubsystemService: async () => {
        if (options.catalogError) throw options.catalogError;
        return service;
      },
    },
    connectionStatus: {
      update: async (
        clientId: string,
        serviceId: string,
        status: string,
        operation: string,
        operationId: string | undefined,
        message: string,
        information?: Record<string, unknown>
      ) =>
        statusUpdates.push({
          clientId,
          serviceId,
          status,
          operation,
          operationId,
          message,
          ...(information ? { information } : {}),
        }),
    },
    patternsEvaluator: {
      buildResourcesUsingConnectionRequest: async (
        _id: string,
        _action: string,
        _service: unknown,
        request: unknown
      ) => {
        policyRequests.push(request);
        if (options.provisioningError) throw options.provisioningError;
        return [
          {
            _gateway_id: 'gateway-1',
            documents: [{ kind: 'Information', name: 'details' }],
          },
        ];
      },
    },
    resourceDispatcher: {
      dispatch: async (...args: unknown[]) => {
        dispatches.push(args);
        return (
          (typeof options.results === 'function'
            ? options.results()
            : options.results) ?? [{ provider: 'info', status: 'applied' }]
        );
      },
    },
    activity: {
      publishActivity: async (entry: unknown) => activity.push(entry),
    },
  } as unknown as Services;

  return {
    controller: new ConnectionsController(services, options.logger),
    statusUpdates,
    activity,
    dispatches,
    policyRequests,
  };
}

for (const action of ['apply', 'preview', 'diff'] as const) {
  test(`${action} through /connections handles a CSS token rejection during catalog lookup`, async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    const logError = t.mock.method(app.log, 'error');
    const catalogError = Object.assign(new Error('CSS token request rejected'), {
      statusCode: 401,
      code: 'invalid_client',
    });
    const { controller, statusUpdates, activity, dispatches } = setup({
      catalogError,
      logger: app.log,
    });
    app.decorate('controllers', { connections: controller });
    for (const schema of resourceSchemas) app.addSchema(schema);
    await app.register(errorHandler);
    await app.register(registerResourcesRoutes, { prefix: '/v1' });

    const response = await app.inject({
      method: 'POST',
      url: `/v1/connections/connection-1?action=${action}`,
      payload: connectionRequest,
    });

    assert.deepEqual(activity, []);
    assert.deepEqual(dispatches, []);
    if (action === 'apply') {
      assert.equal(response.statusCode, 500);
      assert.equal(response.json().code, 'INTERNAL_ERROR');
      assert.deepEqual(statusUpdates, [
        {
          clientId: connectionRequest.clientId,
          serviceId: connectionRequest.serviceId,
          operationId: connectionRequest.operationId,
          status: 'failed',
          operation: 'provision',
          message:
            'Provisioning failed during the SDX Member catalog lookup. See provisioner logs for details.',
        },
      ]);
      assert.ok(
        logError.mock.calls.some(({ arguments: args }) => {
          const [context, message] = args as unknown[];
          return (
            message === 'SDX Member catalog lookup failed' &&
            (context as { err: unknown }).err === catalogError
          );
        })
      );
    } else {
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().code, 'invalid_client');
      assert.deepEqual(statusUpdates, []);
    }
  });
}

test('apply writes pending and provisioned statuses', async () => {
  const { controller, statusUpdates, policyRequests } = setup();

  const response = await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'apply'
  );

  assert.equal(response.applied, 1);
  assert.deepEqual(
    statusUpdates.map(({ clientId, serviceId, status, operation }) => ({
      clientId,
      serviceId,
      status,
      operation,
    })),
    [
      {
        clientId: 'client-1',
        serviceId: 'service-1',
        status: 'pending',
        operation: 'provision',
      },
      {
        clientId: 'client-1',
        serviceId: 'service-1',
        status: 'provisioned',
        operation: 'provision',
      },
    ]
  );
  assert.equal(policyRequests[0].operationId, undefined);
  assert.equal(policyRequests[0].clientId, 'client-1');
});

test('apply copies produced Information data into provisioned status', async () => {
  const { controller, statusUpdates } = setup({
    results: [
      {
        provider: 'info',
        status: 'applied',
        details: {
          endpoint: 'https://consumer.example/sdx/0/client-1',
        },
      },
      {
        provider: 'info',
        status: 'applied',
        details: {
          spec: '/catalog/services/service-1/oas-spec',
        },
      },
    ],
  });

  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'apply'
  );

  assert.deepEqual(statusUpdates[1].information, {
    endpoint: 'https://consumer.example/sdx/0/client-1',
    spec: '/catalog/services/service-1/oas-spec',
  });
});

test('apply writes failed after partial provider failure', async () => {
  const { controller, statusUpdates } = setup({
    results: [
      { provider: 'aps', status: 'applied' },
      { provider: 'gwa', status: 'failed' },
    ],
  });

  const response = await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'apply'
  );

  assert.equal(response.applied, 1);
  assert.equal(response.failed, 1);
  assert.equal(statusUpdates[0].status, 'pending');
  assert.deepEqual(statusUpdates[1], {
    clientId: 'client-1',
    serviceId: 'service-1',
    status: 'failed',
    operation: 'provision',
    operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
    message: 'Provisioning failed for 1 provider batch: gwa.',
  });
});

test('apply writes failed after a thrown provisioning exception', async () => {
  const { controller, statusUpdates } = setup({
    provisioningError: new Error('secret upstream detail'),
  });

  await assert.rejects(
    controller.onConnectionRequestChange(
      'connection-1',
      connectionRequest,
      'apply'
    ),
    /unexpected error occurred/
  );
  assert.equal(statusUpdates[0].status, 'pending');
  assert.deepEqual(statusUpdates[1], {
    clientId: 'client-1',
    serviceId: 'service-1',
    status: 'failed',
    operation: 'provision',
    operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
    message:
      'Provisioning failed unexpectedly. See provisioner logs for details.',
  });
});

test('preview and diff do not update provisioner status', async () => {
  for (const action of ['preview', 'diff'] as const) {
    const { controller, statusUpdates } = setup();
    await controller.onConnectionRequestChange(
      'connection-1',
      connectionRequest,
      action
    );
    assert.deepEqual(statusUpdates, []);
  }
});

test('delete writes deprovisioning and deprovisioned statuses', async () => {
  const { controller, statusUpdates } = setup();
  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'delete'
  );
  assert.deepEqual(
    statusUpdates.map(({ status, operation }) => ({ status, operation })),
    [
      { status: 'deprovisioning', operation: 'deprovision' },
      { status: 'deprovisioned', operation: 'deprovision' },
    ]
  );
});

test('delete retries after failure and remains idempotent after success', async () => {
  const results = [
    [{ provider: 'gwa', status: 'failed' }] as TResourceResult[],
    [{ provider: 'gwa', status: 'applied' }] as TResourceResult[],
    [{ provider: 'gwa', status: 'applied' }] as TResourceResult[],
  ];
  const { controller, statusUpdates, dispatches } = setup({
    results: () => results.shift()!,
  });

  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'delete'
  );
  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'delete'
  );
  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'delete'
  );

  assert.deepEqual(
    statusUpdates.map(({ status }) => status),
    [
      'deprovisioning',
      'failed',
      'deprovisioning',
      'deprovisioned',
      'deprovisioning',
      'deprovisioned',
    ]
  );
  assert.deepEqual(
    dispatches.map((args) => args[3]),
    ['delete', 'delete', 'delete']
  );
});

test('delete writes failed after a partial provider failure', async () => {
  const { controller, statusUpdates } = setup({
    results: [
      { provider: 'aps', status: 'applied' },
      { provider: 'gwa', status: 'failed' },
    ],
  });

  await controller.onConnectionRequestChange(
    'connection-1',
    connectionRequest,
    'delete'
  );

  assert.deepEqual(statusUpdates[1], {
    clientId: 'client-1',
    serviceId: 'service-1',
    status: 'failed',
    operation: 'deprovision',
    operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
    message: 'Deprovisioning failed for 1 provider batch: gwa.',
  });
});

test('delete writes failed after a thrown deprovisioning exception', async () => {
  const { controller, statusUpdates } = setup({
    provisioningError: new Error('secret upstream detail'),
  });

  await assert.rejects(
    controller.onConnectionRequestChange(
      'connection-1',
      connectionRequest,
      'delete'
    ),
    /unexpected error occurred/
  );
  assert.deepEqual(statusUpdates[1], {
    clientId: 'client-1',
    serviceId: 'service-1',
    status: 'failed',
    operation: 'deprovision',
    operationId: '88a7d896-1d5a-4a86-9af4-ac9ca80185b0',
    message:
      'Deprovisioning failed unexpectedly. See provisioner logs for details.',
  });
});

test('activity records the requested lifecycle action and operation id', async () => {
  const { controller, activity } = setup();
  await controller.onConnectionRequestChange(
    'connection-1',
    { ...connectionRequest, lifecycleAction: 'retry' },
    'delete'
  );

  assert.equal(
    activity[0].message,
    'Connection client-1 → service-1 retry succeeded'
  );
  const blob = JSON.parse(activity[0].blob[0].blob);
  assert.deepEqual(blob.lifecycle, {
    action: 'retry',
    operationId: connectionRequest.operationId,
    phase: 'delete',
  });
});
