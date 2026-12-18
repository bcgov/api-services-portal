import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OAuthClient } from '../oauth.js';
import { SdxMemberApiClient } from './client.js';
import type { OasUploadContentType } from './client.js';

function recordingClient() {
  const requests: { path: string; init: RequestInit }[] = [];
  const oauth: OAuthClient = {
    name: 'test',
    baseUrl: 'http://example.test/ds/api/sdx/v1',
    configured: true,
    getToken: async () => 'test-token',
    fetch: async (path, init = {}) => {
      requests.push({ path, init });
      return new Response(JSON.stringify({ result: 'created', id: '1' }));
    },
  };
  return { client: new SdxMemberApiClient(oauth), requests };
}

const document = {
  openapi: '3.0.3',
  info: { title: 'Test', version: '1.0.0' },
  paths: {},
};
const query = {
  subsystem: 'a/b',
  environment: 'dev',
  upstreamUrl: 'https://example.test/a?b=c',
};

test('uploads a JSON object once and includes all upload query parameters', async () => {
  const { client, requests } = recordingClient();
  await client.createOASService('org/name', query, document);
  assert.equal(requests[0].init.body, JSON.stringify(document));
  assert.equal(
    new Headers(requests[0].init.headers).get('content-type'),
    'application/json'
  );
  assert.equal(requests[0].init.method, 'PUT');
  const url = new URL(requests[0].path, 'http://example.test/');
  assert.equal(url.pathname, '/organizations/org%2Fname/oas-services');
  assert.deepEqual(Object.fromEntries(url.searchParams), query);
});

for (const [contentType, documentText] of [
  ['application/json', JSON.stringify(document, null, 2)],
  [
    'application/yaml',
    'openapi: 3.0.3\ninfo:\n  title: Test\n  version: 1.0.0\npaths: {}\n',
  ],
  ['application/octet-stream', JSON.stringify(document)],
] as [OasUploadContentType, string][]) {
  test(`uploads raw ${contentType} without JSON string serialization`, async () => {
    const { client, requests } = recordingClient();
    await client.createOASService('org', query, documentText, contentType);
    assert.equal(requests[0].init.body, documentText);
    assert.equal(
      new Headers(requests[0].init.headers).get('content-type'),
      contentType
    );
  });
}

test('rejects object bodies for raw media types before making a request', () => {
  const { client, requests } = recordingClient();
  assert.throws(
    () => client.createOASService('org', query, document, 'application/yaml'),
    /raw document string/
  );
  assert.equal(requests.length, 0);
});

test('preserves JSON serialization for other member API operations', async () => {
  const { client, requests } = recordingClient();
  await client.upsertConnection('org', { clientId: 'client-id', serviceId: 'service-id' });
  assert.equal(
    requests[0].init.body,
    JSON.stringify({ clientId: 'client-id', serviceId: 'service-id' })
  );
  assert.equal(
    new Headers(requests[0].init.headers).get('content-type'),
    'application/json'
  );
});
