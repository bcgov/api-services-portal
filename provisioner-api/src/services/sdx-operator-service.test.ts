import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SdxOperatorService } from './sdx-operator-service.js';

for (const host of ['pzgw.bct.servers.sdx', 'pzgw.bct.apsdev.servers.sdx']) {
  test(`CSR uses registered host ${host} and logical identity`, async () => {
    let request: any;
    const service = new SdxOperatorService(
      {
        listRuntimeGroups: async () => [
          { name: 'pzgw', environment: 'bc', host: 'wrong.bc.servers.sdx' },
          { name: 'pzgw', environment: 'bct', host },
        ],
        listOrganizations: async () => [
          {
            name: 'citz',
            title: 'CITZ',
            member: { memberClass: 'MIN', memberId: 'CITZ' },
          },
        ],
      } as any,
      {
        createCsr: async (environment: string, runtime: string, body: any) => {
          request = { environment, runtime, body };
          return {};
        },
      } as any
    );
    await service.createCsr('citz', 'pzgw', 'bct', {});
    assert.equal(request.environment, 'bct');
    assert.equal(request.runtime, 'pzgw');
    assert.equal(request.body.san, `min-citz.${host}`);
    assert.equal(request.body.serial_number, 'BCT/MIN/PZGW');
  });
}

test('missing registered host rejects before requesting a certificate', async () => {
  const service = new SdxOperatorService(
    {
      listRuntimeGroups: async () => [{ name: 'pzgw', environment: 'bct' }],
      listOrganizations: async () => [
        { name: 'citz', member: { memberClass: 'MIN', memberId: 'CITZ' } },
      ],
    } as any,
    {
      createCsr: async () => assert.fail('must not request a certificate'),
    } as any
  );
  await assert.rejects(
    service.createCsr('citz', 'pzgw', 'bct', {}),
    /no registered host/
  );
});
