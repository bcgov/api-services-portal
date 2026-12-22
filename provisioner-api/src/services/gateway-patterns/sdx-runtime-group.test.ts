import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resetEnvironmentsCache } from '../../config/environments.js';
import { SDXRuntimeGroupPattern } from './sdx-runtime-group.js';

test('each edge serves discovery for any published keyset under the public prefix', (t) => {
  const path = join(tmpdir(), `sdx-registry-${process.pid}.json`);
  const previous = process.env.ENVIRONMENTS_CONFIG_FILE;
  writeFileSync(
    path,
    JSON.stringify({
      dev: {
        oauth_token_url: 'https://issuer.example/token',
        kong_admin_url: 'http://kong-admin',
        operator_edge_url: 'https://operator.example/',
        public_url: 'https://sdx.example/',
      },
    })
  );
  t.after(() => {
    if (previous === undefined) delete process.env.ENVIRONMENTS_CONFIG_FILE;
    else process.env.ENVIRONMENTS_CONFIG_FILE = previous;
    resetEnvironmentsCache();
    unlinkSync(path);
  });
  process.env.ENVIRONMENTS_CONFIG_FILE = path;
  resetEnvironmentsCache();

  const pattern = new SDXRuntimeGroupPattern({} as never);
  for (const name of ['one', 'two']) {
    const resources = pattern.eval(
      { organization: 'org', runtimeGroupName: name, environment: 'dev' },
      {
        gatewayId: 'gw',
        runtimeGroup: {
          name,
          host: `${name}.example`,
          consumerEndpoint: `https://${name}.example`,
          sdxEndpoint: `https://${name}.internal`,
        } as never,
      }
    );
    const service = resources.find((s) => s.name.endsWith('.JWKS'))!;
    const registry = service.plugins.find((p) => p.name === 'trust-registry');
    assert.deepEqual(registry?.config, {
      issuer_prefix: 'https://sdx.example/keysets/',
    });
    const paths = service.routes[0].paths;
    assert.ok(paths.includes('/.well-known/jwks.json'));
    const path = paths.find((p) => p.includes('openid-configuration'))!;
    assert.ok(path.startsWith('~/'));
    const discovery = new RegExp(path.slice(1));
    for (const set of ['sdx.edge.one.dev', 'sdx.edge.two.dev']) {
      const url = `/keysets/${set}/.well-known/openid-configuration`;
      assert.equal(discovery.exec(url)?.groups?.key_set, set);
      assert.ok(!discovery.test(url + '/extra'));
    }
  }
});
