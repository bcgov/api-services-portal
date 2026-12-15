import {
  getCatalogOrganization,
  getCatalogServices,
} from '../../../services/gateway-patterns/catalog-details';

const org = {
  name: 'org',
  title: 'Organization',
  tags: '["member_class:MIN","member_id:ABC"]',
};
const context = (data) => ({
  executeGraphQL: jest.fn().mockResolvedValue({ data }),
});

test('organization cards include clients without services and provider counts', async () => {
  const ctx = context({
    allOrganizations: [org],
    allSubsystems: [{ name: 'CLIENT' }, { name: 'API' }],
    allOpenAPISpecs: Array(2).fill({ subsystem: { name: 'API' } }),
  });
  const result = await getCatalogOrganization(ctx, 'org', true);
  expect(ctx.executeGraphQL).toHaveBeenCalledWith({
    variables: { name: 'org', cards: true },
    query: expect.stringContaining(
      'subsystem: { organization: { name: $name } }'
    ),
  });
  expect(result.subsystems.map((s) => [s.clientId, s.serviceCount])).toEqual([
    ['MIN.ABC.CLIENT', 0],
    ['MIN.ABC.API', 2],
  ]);
  expect(result.tags).toBeUndefined();
});

test('organization expansion is opt-in and missing members are excluded', async () => {
  const ctx = context({ allOrganizations: [org] });
  expect(await getCatalogOrganization(ctx, 'org', false)).not.toHaveProperty(
    'subsystems'
  );
  expect(ctx.executeGraphQL.mock.calls[0][0].variables.cards).toBe(false);
  for (const allOrganizations of [[], [{ ...org, tags: '[]' }]]) {
    await expect(
      getCatalogOrganization(context({ allOrganizations }), 'org', true)
    ).rejects.toThrow('Organization not found');
  }
});

test('services are constrained by both organization and subsystem without fetching specs', async () => {
  const ctx = context({
    allOpenAPISpecs: [{ name: 'service', operations: '[{"method":"GET"}]' }],
  });
  expect(await getCatalogServices(ctx, 'org', 'API')).toEqual([
    { name: 'service', operations: [{ method: 'GET', scopes: [] }] },
  ]);
  const { query, variables } = ctx.executeGraphQL.mock.calls[0][0];
  expect(variables).toEqual({ organization: 'org', name: 'API' });
  expect(query).toContain(
    'subsystem: { organization: { name: $organization }, name: $name }'
  );
  expect(query).not.toMatch(/\b(spec|upstreamUrl|gateway)\b/);
});
