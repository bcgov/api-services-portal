const { NamespaceService } = require('../../../services/org-groups');
const { KeycloakGroupService } = require('../../../services/keycloak');

describe('Runtime group namespace permitted domains', () => {
  it('lists active namespaces with their organizations for the requested runtime group', async () => {
    const root = { name: 'ns', id: 'root', subGroups: [] };
    const groups = [
      {
        name: 'sdx-rg-myrg',
        attributes: {
          'perm-runtime-group': ['myrg'],
          'perm-domains': ['old.example', 'unrelated.example'],
          org: ['runtime-owner'],
        },
      },
      {
        name: 'sdx-gw-client',
        attributes: {
          'perm-runtime-group': ['myrg'],
          org: ['client-org'],
        },
      },
      {
        name: 'sdx-gw-decommissioned',
        attributes: {
          'perm-runtime-group': ['myrg'],
          'perm-domains': ['old.example'],
          decommissioned: ['true'],
          org: ['retired-org'],
        },
      },
      {
        name: 'sdx-rg-other',
        attributes: {
          'perm-runtime-group': ['other'],
          'perm-domains': ['other.example'],
        },
      },
    ];
    const groupService = {
      getGroups: jest.fn().mockResolvedValue([root]),
      listAllSubGroups: jest.fn().mockResolvedValue(groups),
    };
    const service = new NamespaceService('https://issuer', groupService);

    const result = await service.listNamespacesByRuntimeGroup('myrg');

    expect(groupService.getGroups).toHaveBeenCalledWith('ns', false);
    expect(result).toEqual([
      {
        name: 'sdx-rg-myrg',
        org: 'runtime-owner',
        permDomains: ['old.example', 'unrelated.example'],
      },
      {
        name: 'sdx-gw-client',
        org: 'client-org',
        permDomains: [],
      },
    ]);

    result[0].permDomains.push('mutated.example');
    expect(groups[0].attributes['perm-domains']).not.toContain(
      'mutated.example'
    );
  });

  it('updates only perm-domains and preserves every other group attribute', async () => {
    const group = {
      id: 'group-1',
      name: 'sdx-rg-myrg',
      attributes: {
        'perm-runtime-group': ['myrg'],
        'perm-data-plane': ['sdx-edge'],
        'perm-domains': ['old.example'],
      },
    };
    const groupService = {
      getGroup: jest.fn().mockResolvedValue(group),
      updateGroup: jest.fn().mockResolvedValue(undefined),
    };
    const service = new NamespaceService('https://issuer', groupService);

    await expect(
      service.setPermittedDomains('sdx-rg-myrg', [
        'unrelated.example',
        'new.example',
      ])
    ).resolves.toBe(true);

    expect(groupService.updateGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: {
          'perm-runtime-group': ['myrg'],
          'perm-data-plane': ['sdx-edge'],
          'perm-domains': ['unrelated.example', 'new.example'],
        },
      })
    );
  });

  it('skips the Keycloak write when permitted domains are already synchronized', async () => {
    const groupService = {
      getGroup: jest.fn().mockResolvedValue({
        id: 'group-1',
        attributes: { 'perm-domains': ['new.example'] },
      }),
      updateGroup: jest.fn(),
    };
    const service = new NamespaceService('https://issuer', groupService);

    await expect(
      service.setPermittedDomains('sdx-rg-myrg', ['new.example'])
    ).resolves.toBe(false);
    expect(groupService.updateGroup).not.toHaveBeenCalled();
  });
});

describe('Keycloak subgroup pagination', () => {
  it('pages through more than 1000 subgroups', async () => {
    const service = new KeycloakGroupService('https://provider/realms/abc');
    const firstPage = Array.from({ length: 1000 }, (_value, index) => ({
      id: `group-${index}`,
      name: `group-${index}`,
    }));
    const secondPage = [
      { id: 'group-1000', name: 'group-1000' },
      { id: 'group-1001', name: 'group-1001' },
    ];
    const listSubGroups = jest
      .spyOn(service.getAdminClient().groups, 'listSubGroups')
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage)
      .mockResolvedValueOnce([]);

    const result = await service.listAllSubGroups({ id: 'ns-root' });

    expect(result).toHaveLength(1002);
    expect(listSubGroups).toHaveBeenNthCalledWith(1, {
      parentId: 'ns-root',
      briefRepresentation: false,
      first: 0,
      max: 1000,
    });
    expect(listSubGroups).toHaveBeenNthCalledWith(2, {
      parentId: 'ns-root',
      briefRepresentation: false,
      first: 1000,
      max: 1000,
    });
    expect(listSubGroups).toHaveBeenNthCalledWith(3, {
      parentId: 'ns-root',
      briefRepresentation: false,
      first: 1002,
      max: 1000,
    });
  });
});
