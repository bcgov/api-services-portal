const {
  getRecords,
  syncRecordsThrowErrors,
} = require('../../../batch/feed-worker');
const {
  RuntimeGroupService,
} = require('../../../services/batch/runtime-group');
const { ConflictError } = require('../../../services/conflict-error');

jest.mock('../../../batch/feed-worker', () => ({
  deleteRecordByInternalId: jest.fn(),
  getRecords: jest.fn(),
  removeEmpty: jest.fn((record) => record),
  removeKeys: jest.fn((record) => record),
  replaceKey: jest.fn((record) => record),
  syncRecordsThrowErrors: jest.fn(),
  transformAllRefID: jest.fn((record) => record),
}));

describe('RuntimeGroupService consumerEndpoint synchronization', () => {
  const context = {};
  const existing = {
    id: 'runtime-group-dev',
    name: 'myrg',
    environment: 'dev',
    namespace: 'sdx-rg-myrg',
    host: 'myrg.dev.servers.sdx',
    consumerEndpoint: 'https://old.example/path',
    organization: { name: 'ministry-of-citz' },
    hostedOrganizations: [{ name: 'ministry-of-citz' }],
  };

  let namespaceService;
  let namespaceServiceFactory;
  let provisioner;

  function createService() {
    return new RuntimeGroupService({
      namespaceServiceFactory,
      provisioner,
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SDX_RESERVED_DOMAINS = 'reserved.example';
    process.env.PROVISIONER_URL = 'https://provisioner';

    namespaceService = {
      listNamespacesByRuntimeGroup: jest.fn().mockResolvedValue([]),
      setPermittedDomains: jest.fn().mockResolvedValue(true),
    };
    namespaceServiceFactory = jest.fn().mockResolvedValue(namespaceService);
    provisioner = {
      getGatewayResources: jest.fn().mockResolvedValue([]),
    };
    getRecords.mockResolvedValue([existing]);
    syncRecordsThrowErrors.mockResolvedValue({
      status: 200,
      result: 'updated',
      id: existing.id,
    });
  });

  afterEach(() => {
    delete process.env.SDX_RUNTIME_HOST_DOMAINS;
    delete process.env.SDX_RESERVED_DOMAINS;
    delete process.env.PROVISIONER_URL;
  });

  it('creates a runtime group with defaults without attempting reconciliation', async () => {
    const service = createService();

    await service.upsertRuntimeGroup(context, {
      name: 'myrg',
      environment: 'dev',
      organization: 'ministry-of-citz',
    });

    expect(namespaceServiceFactory).not.toHaveBeenCalled();
    expect(syncRecordsThrowErrors).toHaveBeenCalledWith(
      context,
      'RuntimeGroup',
      undefined,
      expect.objectContaining({
        host: 'myrg.dev.servers.sdx',
        sdxEndpoint: 'https://myrg.dev.servers.sdx',
        consumerEndpoint: 'http://internal.myrg.dev.servers.sdx',
      })
    );
  });

  it('uses an environment domain for new hosts and default endpoints', async () => {
    process.env.SDX_RUNTIME_HOST_DOMAINS = JSON.stringify({
      bct: 'apsdev.servers.sdx',
    });
    await createService().upsertRuntimeGroup(context, {
      name: 'pzgw',
      environment: 'bct',
    });
    expect(syncRecordsThrowErrors).toHaveBeenCalledWith(
      context,
      'RuntimeGroup',
      undefined,
      expect.objectContaining({
        host: 'pzgw.bct.apsdev.servers.sdx',
        sdxEndpoint: 'https://pzgw.bct.apsdev.servers.sdx',
        consumerEndpoint: 'http://internal.pzgw.bct.apsdev.servers.sdx',
      })
    );
  });

  it('preserves an existing host when deployment configuration changes', async () => {
    process.env.SDX_RUNTIME_HOST_DOMAINS = JSON.stringify({
      dev: 'apsdev.servers.sdx',
    });
    await createService().upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: existing.consumerEndpoint,
      },
      existing
    );
    expect(syncRecordsThrowErrors).toHaveBeenCalledWith(
      context,
      'RuntimeGroup',
      undefined,
      expect.objectContaining({ host: existing.host })
    );
  });

  it('does not inspect or modify gateway permissions when the normalized hostname is unchanged', async () => {
    const service = createService();
    const current = {
      ...existing,
      consumerEndpoint: 'https://OLD.EXAMPLE.:443/old-path',
    };

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'http://old.example/new-path',
      },
      current
    );

    expect(namespaceServiceFactory).not.toHaveBeenCalled();
    expect(provisioner.getGatewayResources).not.toHaveBeenCalled();
    expect(namespaceService.setPermittedDomains).not.toHaveBeenCalled();
    expect(syncRecordsThrowErrors).toHaveBeenCalledTimes(1);
  });

  it('rejects before any write when an affected gateway contains routes', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'unrelated.example'],
      },
      {
        name: 'sdx-gw-client',
        org: 'ministry-of-citz',
        permDomains: ['old.example'],
      },
    ]);
    provisioner.getGatewayResources.mockImplementation((gatewayId) =>
      Promise.resolve(
        gatewayId === 'sdx-gw-client'
          ? [{ entity_name: 'routes', entity_id: 'route-1' }]
          : [{ entity_name: 'services', entity_id: 'service-1' }]
      )
    );
    const service = createService();

    const update = service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    await expect(update).rejects.toEqual(
      expect.objectContaining({
        status: 409,
        code: 'conflict',
        message: expect.stringContaining('sdx-gw-client'),
      })
    );
    await expect(update).rejects.toBeInstanceOf(ConflictError);
    expect(getRecords).toHaveBeenCalledTimes(1);
    expect(provisioner.getGatewayResources).toHaveBeenCalledWith(
      'sdx-rg-myrg',
      'dev'
    );
    expect(provisioner.getGatewayResources).toHaveBeenCalledWith(
      'sdx-gw-client',
      'dev'
    );
    expect(namespaceService.setPermittedDomains).not.toHaveBeenCalled();
    expect(syncRecordsThrowErrors).not.toHaveBeenCalled();
  });

  it('updates every affected namespace, preserves unrelated domains, and writes the database last', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'unrelated.example'],
      },
      {
        name: 'sdx-gw-client',
        org: 'ministry-of-citz',
        permDomains: ['new.example', 'old.example', 'client.example'],
      },
    ]);
    getRecords.mockResolvedValue([existing]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example/path',
      },
      existing
    );

    expect(provisioner.getGatewayResources).toHaveBeenCalledTimes(2);
    expect(namespaceService.setPermittedDomains).toHaveBeenNthCalledWith(
      1,
      'sdx-rg-myrg',
      ['unrelated.example', 'new.example']
    );
    expect(namespaceService.setPermittedDomains).toHaveBeenNthCalledWith(
      2,
      'sdx-gw-client',
      ['new.example', 'client.example']
    );
    expect(namespaceService.setPermittedDomains).toHaveBeenCalledTimes(2);
    expect(
      namespaceService.setPermittedDomains.mock.invocationCallOrder[1]
    ).toBeLessThan(syncRecordsThrowErrors.mock.invocationCallOrder[0]);
  });

  it('does not inspect routes or modify a namespace for another environment', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-gw-dev-org',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'dev-org.example'],
      },
      {
        name: 'sdx-gw-test-org',
        org: 'ministry-of-health',
        permDomains: ['old.example', 'test-org.example'],
      },
    ]);
    provisioner.getGatewayResources.mockImplementation(
      (_gatewayId, environment) =>
        Promise.resolve(
          environment === 'test'
            ? [{ entity_name: 'routes', entity_id: 'test-route' }]
            : []
        )
    );
    getRecords.mockResolvedValue([
      existing,
      {
        ...existing,
        id: 'runtime-group-test',
        environment: 'test',
        consumerEndpoint: 'https://test.example',
        organization: { name: 'ministry-of-health' },
        hostedOrganizations: [{ name: 'ministry-of-health' }],
      },
    ]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    expect(provisioner.getGatewayResources).toHaveBeenCalledTimes(1);
    expect(provisioner.getGatewayResources).toHaveBeenCalledWith(
      'sdx-gw-dev-org',
      'dev'
    );
    expect(provisioner.getGatewayResources).not.toHaveBeenCalledWith(
      expect.anything(),
      'test'
    );
    expect(namespaceService.setPermittedDomains).toHaveBeenCalledTimes(1);
    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-gw-dev-org',
      ['dev-org.example', 'new.example']
    );
  });

  it('reconciles a shared hostname only for organizations hosted by the changed environment', async () => {
    const prod = {
      ...existing,
      id: 'runtime-group-prod',
      environment: 'prod',
      host: 'myrg.prod.servers.sdx',
      consumerEndpoint: 'https://shared.example',
      hostedOrganizations: [{ name: 'org-b' }],
    };
    const dev = {
      ...existing,
      id: 'runtime-group-dev',
      environment: 'dev',
      host: 'myrg.dev.servers.sdx',
      consumerEndpoint: 'https://shared.example',
      hostedOrganizations: [{ name: 'org-a' }],
    };
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-gw-org-a',
        org: 'org-a',
        permDomains: ['shared.example', 'org-a.example'],
      },
      {
        name: 'sdx-gw-org-b',
        org: 'org-b',
        permDomains: ['shared.example', 'org-b.example'],
      },
    ]);
    getRecords.mockResolvedValue([dev, prod]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'prod',
        consumerEndpoint: 'https://prod.example',
      },
      prod
    );

    expect(provisioner.getGatewayResources).toHaveBeenCalledTimes(1);
    expect(provisioner.getGatewayResources).toHaveBeenCalledWith(
      'sdx-gw-org-b',
      'prod'
    );
    expect(namespaceService.setPermittedDomains).toHaveBeenCalledTimes(1);
    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-gw-org-b',
      ['org-b.example', 'prod.example']
    );
    expect(namespaceService.setPermittedDomains).not.toHaveBeenCalledWith(
      'sdx-gw-org-a',
      expect.anything()
    );
  });

  it('retains the old hostname when another environment hosting the same organization still requires it', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-gw-client',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'unrelated.example'],
      },
    ]);
    getRecords.mockResolvedValue([
      existing,
      {
        ...existing,
        id: 'runtime-group-test',
        environment: 'test',
        host: 'myrg.test.servers.sdx',
      },
    ]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-gw-client',
      ['old.example', 'unrelated.example', 'new.example']
    );
  });

  it('retains the old hostname on the shared runtime-group gateway for another environment', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'unrelated.example'],
      },
    ]);
    getRecords.mockResolvedValue([
      existing,
      {
        ...existing,
        id: 'runtime-group-test',
        environment: 'test',
        host: 'myrg.test.servers.sdx',
        hostedOrganizations: [{ name: 'ministry-of-health' }],
      },
    ]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-rg-myrg',
      ['old.example', 'unrelated.example', 'new.example']
    );
  });

  it('retains the old hostname when it is a reserved domain', async () => {
    delete process.env.SDX_RESERVED_DOMAINS;
    const current = {
      ...existing,
      consumerEndpoint: 'https://pzgw.api.gov.bc.ca',
    };
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['pzgw.api.gov.bc.ca', 'unrelated.example'],
      },
    ]);
    getRecords.mockResolvedValue([current]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      current
    );

    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-rg-myrg',
      ['pzgw.api.gov.bc.ca', 'unrelated.example', 'new.example']
    );
  });

  it('does not add a duplicate when the new hostname is already permitted', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['old.example', 'NEW.EXAMPLE.', 'unrelated.example'],
      },
    ]);
    const service = createService();

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    expect(namespaceService.setPermittedDomains).toHaveBeenCalledWith(
      'sdx-rg-myrg',
      ['NEW.EXAMPLE.', 'unrelated.example']
    );
  });

  it('keeps the database unchanged after a partial namespace failure so the update can be retried', async () => {
    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['old.example'],
      },
      {
        name: 'sdx-gw-client',
        org: 'ministry-of-citz',
        permDomains: ['old.example'],
      },
    ]);
    namespaceService.setPermittedDomains
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('Keycloak unavailable'));
    const service = createService();

    await expect(
      service.upsertRuntimeGroup(
        context,
        {
          name: 'myrg',
          environment: 'dev',
          consumerEndpoint: 'https://new.example',
        },
        existing
      )
    ).rejects.toThrow('Keycloak unavailable');

    expect(syncRecordsThrowErrors).not.toHaveBeenCalled();

    namespaceService.listNamespacesByRuntimeGroup.mockResolvedValue([
      {
        name: 'sdx-rg-myrg',
        org: 'ministry-of-citz',
        permDomains: ['new.example'],
      },
      {
        name: 'sdx-gw-client',
        org: 'ministry-of-citz',
        permDomains: ['old.example'],
      },
    ]);
    namespaceService.setPermittedDomains.mockResolvedValue(true);

    await service.upsertRuntimeGroup(
      context,
      {
        name: 'myrg',
        environment: 'dev',
        consumerEndpoint: 'https://new.example',
      },
      existing
    );

    expect(syncRecordsThrowErrors).toHaveBeenCalledTimes(1);
    const retryDomains =
      namespaceService.setPermittedDomains.mock.calls.slice(-1);
    expect(retryDomains).toEqual([['sdx-gw-client', ['new.example']]]);
  });

  it('selects the existing record for the requested environment', async () => {
    const testRecord = {
      ...existing,
      id: 'runtime-group-test',
      environment: 'test',
      consumerEndpoint: 'https://test.example',
    };
    getRecords.mockResolvedValue([existing, testRecord]);
    const service = createService();

    await expect(
      service.checkRuntimeGroup(context, 'ministry-of-citz', 'myrg', 'test')
    ).resolves.toBe(testRecord);
  });

  it('rejects a runtime-group name owned by another organization', async () => {
    getRecords.mockResolvedValue([
      {
        ...existing,
        organization: { name: 'ministry-of-health' },
      },
    ]);
    const service = createService();

    await expect(
      service.checkRuntimeGroup(context, 'ministry-of-citz', 'myrg', 'dev')
    ).rejects.toThrow('Runtime Group not owned by organization');
  });
});
