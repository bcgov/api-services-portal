require('reflect-metadata');

jest.mock('../controllers/ioc/registry', () => ({
  Register: jest.fn(),
}));

const { ApiOpenapiApp } = require('../api-openapi');
const { ConflictError } = require('../services/conflict-error');

describe('ApiOpenapiApp', () => {
  const originalValidationApiUrl = process.env.OAS_VALIDATION_API_URL;
  const originalSdxUiUrl = process.env.SDX_UI_URL;
  const originalSdxEnvironments = process.env.SDX_ENVIRONMENTS;

  afterEach(() => {
    process.env.OAS_VALIDATION_API_URL = originalValidationApiUrl;
    process.env.SDX_UI_URL = originalSdxUiUrl;
    process.env.SDX_ENVIRONMENTS = originalSdxEnvironments;
  });

  it('does not require OAS_VALIDATION_API_URL during construction', () => {
    delete process.env.OAS_VALIDATION_API_URL;

    expect(() => new ApiOpenapiApp()).not.toThrow();
  });

  it('requires OAS_VALIDATION_API_URL when preparing middleware', () => {
    delete process.env.OAS_VALIDATION_API_URL;

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      'OAS_VALIDATION_API_URL is required'
    );
  });

  it('requires OAS_VALIDATION_API_URL to be an absolute http(s) URL', () => {
    process.env.OAS_VALIDATION_API_URL = 'validation.local';

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      'OAS_VALIDATION_API_URL must be an absolute http(s) URL'
    );
  });

  it('accepts an absolute http(s) OAS_VALIDATION_API_URL', () => {
    process.env.OAS_VALIDATION_API_URL = 'https://validation.local';

    expect(() => new ApiOpenapiApp()).not.toThrow();
  });

  it('requires SDX_UI_URL when preparing middleware', () => {
    delete process.env.SDX_UI_URL;

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      'SDX_UI_URL is required'
    );
  });

  it('requires SDX_UI_URL to be an absolute http(s) URL', () => {
    process.env.SDX_UI_URL = 'sdx.local';

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      'SDX_UI_URL must be an absolute http(s) URL'
    );
  });

  it('requires SDX_ENVIRONMENTS when preparing middleware', () => {
    delete process.env.SDX_ENVIRONMENTS;

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      'SDX_ENVIRONMENTS is required'
    );
  });

  it('requires SDX_ENVIRONMENTS labels to be lowercase alphanumeric', () => {
    process.env.SDX_ENVIRONMENTS = 'apsdev,APS TEST';

    expect(() => new ApiOpenapiApp().prepareMiddleware({})).toThrow(
      "SDX_ENVIRONMENTS contains invalid environment label(s) 'APS TEST'"
    );
  });

  it('returns a ConflictError as a 409 JSON response', async () => {
    process.env.OAS_VALIDATION_API_URL = 'https://validation.local';
    process.env.SDX_UI_URL = 'https://sdx.local';
    process.env.SDX_ENVIRONMENTS = 'apsdev';

    const api = new ApiOpenapiApp();
    api.prepareV1 = jest.fn();
    api.prepareV2 = jest.fn();
    api.prepareV3 = jest.fn();
    api.prepareSDXV1 = jest.fn((app) => {
      app.get('/conflict', (_req, _res, next) =>
        next(new ConflictError('Gateway contains routes'))
      );
    });

    const app = api.prepareMiddleware({ keystone: {} });
    const server = app.listen(0);

    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address();
      const response = await fetch(`http://127.0.0.1:${port}/conflict`);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: 'conflict',
        message: 'Gateway contains routes',
      });
    } finally {
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
