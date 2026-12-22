require('reflect-metadata');

jest.mock('../controllers/ioc/registry', () => ({ Register: jest.fn() }));
jest.mock('../controllers/ioc', () => ({
  iocContainer: {
    get: (Controller) => new Controller({ createContext: () => ({}) }),
  },
}));
jest.mock('../auth/auth-tsoa', () => ({ expressAuthentication: jest.fn() }));
jest.mock('../services/workflow/openapi-spec-loader', () => ({
  LoadOpenAPISpec: jest.fn(),
}));
jest.mock('../batch/feed-worker', () => ({
  syncRecordsThrowErrors: jest.fn(),
  getRecordById: jest.fn(),
}));

const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const YAML = require('yaml');
const { ValidateError } = require('@tsoa/runtime');
const { configureApiBodyParsing } = require('../api-body-parser');
const { ApiOpenapiApp } = require('../api-openapi');
const { expressAuthentication } = require('../auth/auth-tsoa');
const { LoadOpenAPISpec } = require('../services/workflow/openapi-spec-loader');
const {
  syncRecordsThrowErrors,
  getRecordById,
} = require('../batch/feed-worker');

const document = {
  openapi: '3.0.3',
  info: { title: 'Upload test — café', version: '1.0.0' },
  paths: {},
};
const json = JSON.stringify(document, null, 2);
const yaml = YAML.stringify(document);
const endpoint = '/ds/api/sdx/v1/organizations/test-org/oas-services';
const query =
  '?subsystem=TEST&environment=dev&upstreamUrl=https%3A%2F%2Fexample.test';

// Use the generated routes and real controller. Only authentication and the
// downstream validation/persistence services are stubbed; requests cross the
// same parent and child Express parsers that Keystone installs in production.
describe('OAS upload HTTP contract', () => {
  let server;
  let baseUrl;
  let spec;

  beforeAll(async () => {
    execFileSync(
      process.execPath,
      [
        require.resolve('@tsoa/cli/dist/cli.js'),
        '-c',
        'tsoa-sdx-v1.json',
        'spec-and-routes',
      ],
      { cwd: path.resolve(__dirname, '..'), stdio: 'pipe' }
    );
    spec = YAML.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../controllers/sdx/v1/openapi.yaml'),
        'utf8'
      )
    );

    const app = express();
    configureApiBodyParsing(app);
    const api = new ApiOpenapiApp();
    api.prepareV1 = jest.fn();
    api.prepareV2 = jest.fn();
    api.prepareV3 = jest.fn();
    // prepareSDXV1 resolves its spec relative to the process cwd (src).
    app.use(api.prepareMiddleware({ keystone: {} }));
    app.post('/ds/api/sdx/v1/json-regression', (req, res) =>
      res.json(req.body)
    );
    app.put(
      '/ds/api/sdx/v1/organizations/test-org/oas-services/other',
      (req, res) => res.json(req.body)
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }, 60000);

  beforeEach(() => {
    jest.clearAllMocks();
    expressAuthentication.mockResolvedValue({ scope: ['Subsystem.Manage'] });
    LoadOpenAPISpec.mockResolvedValue({ name: 'test-service' });
    syncRecordsThrowErrors.mockResolvedValue({ result: 'created', id: '1' });
    getRecordById.mockResolvedValue({ name: 'test-service' });
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  async function upload(body, contentType, suffix = query) {
    return fetch(`${baseUrl}${endpoint}${suffix}`, {
      method: 'PUT',
      body: Buffer.from(body), // No implicit fetch Content-Type for missing-header cases.
      headers: contentType ? { 'Content-Type': contentType } : {},
    });
  }

  it.each([
    ['application/json', json],
    ['application/json; charset=utf-8', json],
    ['Application/JSON; charset=UTF-8', json],
    ['application/yaml', yaml],
    ['application/yaml; charset=utf-8', yaml],
    ['application/octet-stream', yaml],
    ['application/octet-stream', json],
  ])(
    'passes %s bytes unchanged to OAS validation',
    async (contentType, body) => {
      const response = await upload(body, contentType);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        result: 'created',
        id: '1',
        refKey: 'test-service',
      });
      expect(LoadOpenAPISpec).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          organization: 'test-org',
          subsystem: 'TEST',
          environment: 'dev',
          upstreamUrl: 'https://example.test',
          spec: body,
        })
      );
      expect(expressAuthentication).toHaveBeenCalledWith(
        expect.anything(),
        'jwt',
        ['System.Manage', 'Subsystem.Manage']
      );
    }
  );

  it.each([
    'text/plain',
    'application/xml',
    'multipart/form-data',
    'application/problem+json',
    undefined,
  ])(
    'rejects unsupported/missing Content-Type %s with 415',
    async (contentType) => {
      const response = await upload(json, contentType);
      expect(response.status).toBe(415);
      expect((await response.json()).code).toBe('unsupported_media_type');
      expect(LoadOpenAPISpec).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['application/json', ''],
    ['application/yaml', ''],
    ['application/octet-stream', ''],
    ['application/json', '  '],
    ['application/yaml', '  '],
    ['application/json', '{broken'],
    ['application/yaml', 'info: ['],
    ['application/json', yaml],
    ['application/json', JSON.stringify(yaml)],
    ['application/json', 'null'],
    ['application/yaml', '- item'],
    ['application/octet-stream', 'null'],
  ])(
    'rejects empty or malformed %s documents with 422 (%s)',
    async (contentType, body) => {
      const response = await upload(body, contentType);
      expect(response.status).toBe(422);
      expect((await response.json()).fields.body.message).toBeTruthy();
      expect(LoadOpenAPISpec).not.toHaveBeenCalled();
    }
  );

  it.each(['application/json', 'application/yaml', 'application/octet-stream'])(
    'limits %s uploads to 300 KiB',
    async (contentType) => {
      const response = await upload(
        JSON.stringify({ padding: 'x'.repeat(300 * 1024) }),
        contentType
      );
      expect(response.status).toBe(413);
      expect(LoadOpenAPISpec).not.toHaveBeenCalled();
    }
  );

  it('preserves downstream OAS validation errors', async () => {
    LoadOpenAPISpec.mockRejectedValueOnce(
      new ValidateError(
        { spec: { message: 'Missing info' } },
        'Validation Failed'
      )
    );
    const response = await upload('{}', 'application/json');
    expect(response.status).toBe(422);
    expect((await response.json()).fields.spec.message).toBe('Missing info');
    expect(syncRecordsThrowErrors).not.toHaveBeenCalled();
  });

  it('still requires an environment query parameter', async () => {
    const response = await upload(json, 'application/json', '?subsystem=TEST');
    expect(response.status).toBe(422);
    expect(LoadOpenAPISpec).not.toHaveBeenCalled();
  });

  it('still enforces authentication before OAS validation', async () => {
    const { UnauthorizedError } = require('express-jwt');
    expressAuthentication.mockRejectedValueOnce(
      new UnauthorizedError('credentials_required', {
        message: 'No authorization token was found',
      })
    );
    const response = await upload(json, 'application/json');
    expect(response.status).toBe(401);
    expect(LoadOpenAPISpec).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/ds/api/sdx/v1/json-regression'],
    ['PUT', `${endpoint}/other`],
  ])('preserves normal JSON parsing for %s %s', async (method, route) => {
    const response = await fetch(baseUrl + route, {
      method,
      body: json,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(document);
  });

  it('publishes the generated contract with distinct upload schemas', async () => {
    const response = await fetch(`${baseUrl}/ds/api/sdx/v1/openapi.yaml`);
    const published = YAML.parse(await response.text());
    const operation = published.paths['/organizations/{org}/oas-services'].put;
    expect(operation.requestBody).toEqual(
      spec.paths['/organizations/{org}/oas-services'].put.requestBody
    );
    expect(Object.keys(operation.requestBody.content).sort()).toEqual([
      'application/json',
      'application/octet-stream',
      'application/yaml',
    ]);
    expect(operation.requestBody.required).toBe(true);
    expect(operation.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      additionalProperties: true,
    });
    expect(operation.requestBody.content['application/yaml'].schema).toEqual({
      type: 'string',
    });
    expect(
      operation.requestBody.content['application/octet-stream'].schema
    ).toEqual({ type: 'string', format: 'binary' });
    for (const status of ['413', '415', '422'])
      expect(operation.responses[status]).toBeDefined();
    expect(operation.operationId).toBe('upsertOASService');
    expect(operation.security).toEqual([
      { jwt: ['System.Manage', 'Subsystem.Manage'] },
    ]);
  });
});
