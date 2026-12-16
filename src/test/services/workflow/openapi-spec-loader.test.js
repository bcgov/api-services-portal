const mockValidateRuleset = jest.fn();
const mockBuildServiceName = jest.fn();

jest.mock('../../../services/workflow/openapi-spec-validation-service', () => ({
  OpenAPISpecValidationService: jest.fn().mockImplementation(() => ({
    validateRuleset: mockValidateRuleset,
  })),
}));

jest.mock('../../../services/batch/subsystem', () => ({
  SubsystemService: jest.fn().mockImplementation(() => ({
    findSubsystemByName: jest.fn().mockResolvedValue({
      namespace: 'ns-1',
      name: 'MY-SVC',
      organization: {
        name: 'ministry-of-citz',
        tags: 'ministry: CITZ',
      },
    }),
  })),
}));

jest.mock('../../../services/gateway-patterns/catalog', () => ({
  BuildServiceName: mockBuildServiceName,
}));

const {
  LoadOpenAPISpec,
} = require('../../../services/workflow/openapi-spec-loader');
const YAML = require('yaml');

describe('LoadOpenAPISpec', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBuildServiceName.mockReturnValue('DEV.MIN.CITZ.TEST.v1');
  });

  it('validates the uploaded OpenAPI spec before building the Keystone record', async () => {
    mockValidateRuleset.mockResolvedValue({
      version: 'v0.3.0-test',
      ruleset: 'basic-ruleset',
    });

    const result = await LoadOpenAPISpec(
      {},
      {
        organization: 'ministry-of-citz',
        subsystem: 'MY-SVC',
        environment: 'dev',
        spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
paths: {}
`,
      }
    );

    expect(mockValidateRuleset).toHaveBeenCalledWith(
      expect.stringContaining('openapi: 3.1.0'),
      undefined
    );
    expect(mockBuildServiceName).toHaveBeenCalled();
    expect(result.name).toBe('DEV.MIN.CITZ.TEST.v1');
    expect(result.spec).toContain('x-csbc-api-standard: v0.3.0-test');
    expect(result.spec).toContain('x-csbc-api-standard-ruleset: basic-ruleset');
  });

  it('stores only string tags for each operation across paths and methods', async () => {
    mockValidateRuleset.mockResolvedValue({
      version: 'v0.3.0-test',
      ruleset: 'basic-ruleset',
    });

    const result = await LoadOpenAPISpec(
      {},
      {
        organization: 'ministry-of-citz',
        subsystem: 'MY-SVC',
        environment: 'dev',
        spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
paths:
  /items:
    get:
      tags: [Items, Search]
    post: {}
  /orders:
    get:
      tags: [Orders, 42, null, History]
`,
      }
    );

    expect(JSON.parse(result.operations)).toMatchObject([
      { path: '/items', method: 'GET', tags: ['Items', 'Search'] },
      { path: '/items', method: 'POST', tags: [] },
      { path: '/orders', method: 'GET', tags: ['Orders', 'History'] },
    ]);
  });

  it.each(['YAML', 'JSON'])(
    'ignores path metadata and preserves real operations in %s',
    async (format) => {
      mockValidateRuleset.mockResolvedValue({
        version: 'v0.3.0-test',
        ruleset: 'basic-ruleset',
      });
      const pathItem = {
        summary: 'Shared path summary',
        description: 'Path description',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        servers: [{ url: 'https://api.example.test' }],
        'x-routing': { value: true },
        get: {
          operationId: 'readItem',
          summary: 'Read an item',
          security: [{ oauth: ['items:read'] }],
        },
        post: { operationId: 'createItem', summary: 'Create an item' },
      };
      const spec = {
        openapi: '3.1.0',
        info: { title: 'Test API', version: '1.0.0' },
        paths: {
          '/items/{id}': pathItem,
          '/metadata-only': { parameters: [] },
        },
        components: {
          securitySchemes: {
            oauth: {
              type: 'oauth2',
              flows: {
                authorizationCode: {
                  authorizationUrl: 'https://issuer.example/auth',
                  tokenUrl: 'https://issuer.example/token',
                  scopes: { 'items:read': 'Read items' },
                },
              },
            },
          },
        },
      };
      const result = await LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: format === 'JSON' ? JSON.stringify(spec) : YAML.stringify(spec),
        }
      );
      expect(JSON.parse(result.operations)).toEqual([
        {
          operationId: 'readItem',
          method: 'GET',
          path: '/items/{id}',
          summary: 'Read an item',
          tags: [],
          scopes: [{ name: 'items:read', description: 'Read items' }],
        },
        {
          operationId: 'createItem',
          method: 'POST',
          path: '/items/{id}',
          summary: 'Create an item',
          tags: [],
          scopes: [],
        },
      ]);
      // The uploaded parameter definitions remain in the persisted spec.
      expect(YAML.parse(result.spec).paths['/items/{id}'].parameters).toEqual(
        pathItem.parameters
      );
    }
  );

  it.each(['legacy', 'openapi'])(
    'preserves %s callback definitions without creating catalog operations',
    async (format) => {
      mockValidateRuleset.mockResolvedValue({
        version: 'v0.3.0-test',
        ruleset: 'basic-ruleset',
      });
      const callbacks = {
        notification: {
          '{$request.query.callbackUrl}': {
            parameters: [],
            summary: 'Callback',
            post: { operationId: 'notify', summary: 'Notify' },
          },
        },
      };
      const pathItem = {
        get: { operationId: 'items' },
      };
      if (format === 'legacy') {
        pathItem.callback = callbacks;
      } else {
        pathItem.get.callbacks = callbacks;
      }
      const spec = {
        openapi: '3.1.0',
        info: { title: 'Test API', version: '1.0.0' },
        components: { securitySchemes: {} },
        paths: { '/items': pathItem },
      };
      const result = await LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: YAML.stringify(spec),
        }
      );
      expect(JSON.parse(result.operations)).toEqual([
        {
          operationId: 'items',
          method: 'GET',
          path: '/items',
          summary: '',
          tags: [],
          scopes: [],
        },
      ]);
      expect(YAML.parse(result.spec).paths).toEqual(spec.paths);
    }
  );

  it('keeps all eight OpenAPI 3.0/3.1 HTTP methods', async () => {
    mockValidateRuleset.mockResolvedValue({
      version: 'v0.3.0-test',
      ruleset: 'basic-ruleset',
    });
    const methods = [
      'get',
      'put',
      'post',
      'delete',
      'options',
      'head',
      'patch',
      'trace',
    ];
    const result = await LoadOpenAPISpec(
      {},
      {
        organization: 'ministry-of-citz',
        subsystem: 'MY-SVC',
        environment: 'dev',
        spec: YAML.stringify({
          openapi: '3.1.0',
          info: { title: 'Test API', version: '1.0.0' },
          components: { securitySchemes: {} },
          paths: {
            '/items': Object.fromEntries(
              methods.map((method) => [method, { operationId: method }])
            ),
          },
        }),
      }
    );
    expect(JSON.parse(result.operations).map((op) => op.method)).toEqual(
      methods.map((method) => method.toUpperCase())
    );
  });

  it('passes info.x-csbc-api-standard to the validation service', async () => {
    mockValidateRuleset.mockResolvedValue({
      version: 'v0.2.0-test',
      ruleset: 'custom-ruleset',
    });

    await LoadOpenAPISpec(
      {},
      {
        organization: 'ministry-of-citz',
        subsystem: 'MY-SVC',
        environment: 'dev',
        spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
  x-csbc-api-standard: v0.2.0-test
paths: {}
`,
      }
    );

    expect(mockValidateRuleset).toHaveBeenCalledWith(
      expect.stringContaining('x-csbc-api-standard: v0.2.0-test'),
      'v0.2.0-test'
    );
    expect(mockBuildServiceName).toHaveBeenCalledWith(
      expect.any(Object),
      'dev',
      expect.objectContaining({
        info: expect.objectContaining({
          'x-csbc-api-standard': 'v0.2.0-test',
          'x-csbc-api-standard-ruleset': 'custom-ruleset',
        }),
      })
    );
  });

  it('persists JSON specs as YAML with validation metadata set in info', async () => {
    mockValidateRuleset.mockResolvedValue({
      version: 'v0.3.0-test',
      ruleset: 'strict-ruleset',
    });

    const result = await LoadOpenAPISpec(
      {},
      {
        organization: 'ministry-of-citz',
        subsystem: 'MY-SVC',
        environment: 'dev',
        spec: JSON.stringify({
          openapi: '3.1.0',
          info: {
            title: 'Test API',
            version: '1.0.0',
          },
          paths: {},
        }),
      }
    );

    expect(result.spec.trim()).toContain('openapi: 3.1.0');
    expect(() => JSON.parse(result.spec)).toThrow();
    const parsed = YAML.parse(result.spec);
    expect(parsed.info['x-csbc-api-standard']).toBe('v0.3.0-test');
    expect(parsed.info['x-csbc-api-standard-ruleset']).toBe('strict-ruleset');
  });

  it('rejects an environment that is not in SDX_ENVIRONMENTS before validating the spec', async () => {
    await expect(
      LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'prod',
          spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
paths: {}
`,
        }
      )
    ).rejects.toMatchObject({
      message: 'Validation Failed',
      fields: {
        environment: {
          message:
            "Environment 'prod' is not a valid SDX environment. Valid environments: dev, cyp",
        },
      },
    });

    expect(mockValidateRuleset).not.toHaveBeenCalled();
    expect(mockBuildServiceName).not.toHaveBeenCalled();
  });

  it('stops loading when info.x-csbc-api-standard is not a string', async () => {
    await expect(
      LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
  x-csbc-api-standard: 123
paths: {}
`,
        }
      )
    ).rejects.toMatchObject({
      message: 'Validation Failed',
      fields: {
        'info.x-csbc-api-standard': {
          message: 'info.x-csbc-api-standard must be a non-empty string',
        },
      },
    });

    expect(mockValidateRuleset).not.toHaveBeenCalled();
    expect(mockBuildServiceName).not.toHaveBeenCalled();
  });

  it('returns a validation error when the spec cannot be parsed as YAML or JSON', async () => {
    await expect(
      LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: 'openapi: "3.1.0"\ninfo:\n  title: [',
        }
      )
    ).rejects.toMatchObject({
      message: 'Validation Failed',
      fields: {
        spec: {
          message:
            'Invalid OpenAPI specification format. Spec must be valid YAML or JSON.',
        },
      },
    });

    expect(mockValidateRuleset).not.toHaveBeenCalled();
    expect(mockBuildServiceName).not.toHaveBeenCalled();
  });

  it('stops loading the uploaded spec when validation fails', async () => {
    mockValidateRuleset.mockRejectedValue(new Error('validation failed'));

    await expect(
      LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: `
openapi: 3.1.0
info:
  title: Test API
  version: 1.0.0
paths: {}
`,
        }
      )
    ).rejects.toThrow('validation failed');

    expect(mockBuildServiceName).not.toHaveBeenCalled();
  });

  describe('operation scopes', () => {
    const tokenUrl = 'https://issuer.example/token';
    const authorizationUrl = 'https://issuer.example/auth';

    const loadOperationScopes = async (securitySchemes, security) => {
      const result = await LoadOpenAPISpec(
        {},
        {
          organization: 'ministry-of-citz',
          subsystem: 'MY-SVC',
          environment: 'dev',
          spec: YAML.stringify({
            openapi: '3.1.0',
            info: { title: 'Test API', version: '1.0.0' },
            paths: {
              '/cases': { get: { operationId: 'listCases', security } },
            },
            components: { securitySchemes },
          }),
        }
      );
      return JSON.parse(result.operations)[0].scopes;
    };

    beforeEach(() => {
      mockValidateRuleset.mockResolvedValue({
        version: 'v0.3.0-test',
        ruleset: 'basic-ruleset',
      });
    });

    it('collects scopes declared only under clientCredentials', async () => {
      const scopes = await loadOperationScopes(
        {
          sdx: {
            type: 'oauth2',
            flows: {
              clientCredentials: {
                tokenUrl,
                scopes: {
                  'sdpr:case:read': 'Read cases',
                  'sdpr:case:note:write': 'Write case notes',
                  'sdpr:case:delete': 'Not required by this operation',
                },
              },
            },
          },
        },
        [{ sdx: ['sdpr:case:read', 'sdpr:case:note:write'] }]
      );

      expect(scopes).toEqual([
        { name: 'sdpr:case:read', description: 'Read cases' },
        { name: 'sdpr:case:note:write', description: 'Write case notes' },
      ]);
    });

    it('collects scopes from every oauth2 scheme in every security requirement', async () => {
      const scopes = await loadOperationScopes(
        {
          staff: {
            type: 'oauth2',
            flows: {
              authorizationCode: {
                authorizationUrl,
                tokenUrl,
                scopes: { 'sdpr:case:read': 'Read cases' },
              },
            },
          },
          partner: {
            type: 'oauth2',
            flows: {
              clientCredentials: {
                tokenUrl,
                scopes: { 'sdpr:case:write': 'Write cases' },
              },
            },
          },
          system: {
            type: 'oauth2',
            flows: {
              password: {
                tokenUrl,
                scopes: { 'sdpr:case:audit': 'Audit cases' },
              },
            },
          },
          apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
          oidc: {
            type: 'openIdConnect',
            openIdConnectUrl: 'https://issuer.example/.well-known',
          },
        },
        [
          { apiKey: [], staff: ['sdpr:case:read'] },
          { partner: ['sdpr:case:write'], oidc: ['openid'] },
          { system: ['sdpr:case:audit'] },
        ]
      );

      expect(scopes).toEqual([
        { name: 'sdpr:case:read', description: 'Read cases' },
        { name: 'sdpr:case:write', description: 'Write cases' },
        { name: 'sdpr:case:audit', description: 'Audit cases' },
      ]);
    });

    it('lists a scope declared in several flows and schemes once, authorizationCode first', async () => {
      const scopes = await loadOperationScopes(
        {
          first: {
            type: 'oauth2',
            flows: {
              clientCredentials: {
                tokenUrl,
                scopes: {
                  'sdpr:case:write': 'Write cases',
                  'sdpr:case:read': 'Client credentials description',
                },
              },
              implicit: {
                authorizationUrl,
                scopes: { 'sdpr:case:write': 'Implicit description' },
              },
            },
          },
          second: {
            type: 'oauth2',
            flows: {
              authorizationCode: {
                authorizationUrl,
                tokenUrl,
                scopes: { 'sdpr:case:read': 'Authorization code description' },
              },
              clientCredentials: {
                tokenUrl,
                scopes: { 'sdpr:case:read': 'Second scheme description' },
              },
            },
          },
        },
        [
          { first: ['sdpr:case:read', 'sdpr:case:write'] },
          { second: ['sdpr:case:read'] },
        ]
      );

      expect(scopes).toEqual([
        {
          name: 'sdpr:case:read',
          description: 'Authorization code description',
        },
        { name: 'sdpr:case:write', description: 'Write cases' },
      ]);
    });

    it('follows a security scheme that is a $ref to an oauth2 scheme', async () => {
      const oauth2 = {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl,
            scopes: {
              'for:permit:read': 'Read permits',
              'for:permit:write': 'Write permits',
            },
          },
        },
      };
      const scopes = await loadOperationScopes(
        {
          oauth2,
          oauth2Alias: { $ref: '#/components/securitySchemes/oauth2' },
          // A chain of references, and a name that needs JSON Pointer decoding.
          'sdx/alias~2': { $ref: '#/components/securitySchemes/oauth2Alias' },
          chained: { $ref: '#/components/securitySchemes/sdx~1alias~02' },
        },
        [
          { oauth2Alias: ['for:permit:read'] },
          { chained: ['for:permit:write'] },
        ]
      );

      expect(scopes).toEqual([
        { name: 'for:permit:read', description: 'Read permits' },
        { name: 'for:permit:write', description: 'Write permits' },
      ]);
    });

    it('ignores $ref security schemes that cannot be resolved', async () => {
      const scopes = await loadOperationScopes(
        {
          loopA: { $ref: '#/components/securitySchemes/loopB' },
          loopB: { $ref: '#/components/securitySchemes/loopA' },
          self: { $ref: '#/components/securitySchemes/self' },
          missing: { $ref: '#/components/securitySchemes/nowhere' },
          external: { $ref: 'schemes.yaml#/oauth2' },
        },
        [
          { loopA: ['for:permit:read'] },
          { self: ['for:permit:read'] },
          { missing: ['for:permit:read'] },
          { external: ['for:permit:read'] },
        ]
      );

      expect(scopes).toEqual([]);
    });

    it('ignores scopes required from schemes that are not oauth2', async () => {
      const scopes = await loadOperationScopes(
        {
          oidc: {
            type: 'openIdConnect',
            openIdConnectUrl: 'https://issuer.example/.well-known',
            flows: {
              clientCredentials: {
                tokenUrl,
                scopes: { 'sdpr:case:read': 'Read cases' },
              },
            },
          },
        },
        [{ oidc: ['sdpr:case:read'] }]
      );

      expect(scopes).toEqual([]);
    });

    describe('document-level security', () => {
      const sdx = {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl,
            tokenUrl,
            scopes: {
              'sdpr:case:read': 'Read cases',
              'sdpr:case:admin': 'Administer cases',
            },
          },
        },
      };

      // Loads a spec with one GET operation and returns that operation's scopes.
      const loadScopes = async ({ rootSecurity, operationSecurity }) => {
        const get = { operationId: 'listCases' };
        if (operationSecurity !== undefined) {
          get.security = operationSecurity;
        }
        const spec = {
          openapi: '3.1.0',
          info: { title: 'Test API', version: '1.0.0' },
          paths: { '/cases': { get } },
          components: { securitySchemes: { sdx } },
        };
        if (rootSecurity !== undefined) {
          spec.security = rootSecurity;
        }
        const result = await LoadOpenAPISpec(
          {},
          {
            organization: 'ministry-of-citz',
            subsystem: 'MY-SVC',
            environment: 'dev',
            spec: YAML.stringify(spec),
          }
        );
        return JSON.parse(result.operations)[0].scopes.map((s) => s.name);
      };

      it('inherits the document security when the operation has none', async () => {
        expect(
          await loadScopes({ rootSecurity: [{ sdx: ['sdpr:case:read'] }] })
        ).toEqual(['sdpr:case:read']);
      });

      it('uses the operation security instead of the document security', async () => {
        expect(
          await loadScopes({
            rootSecurity: [{ sdx: ['sdpr:case:read'] }],
            operationSecurity: [{ sdx: ['sdpr:case:admin'] }],
          })
        ).toEqual(['sdpr:case:admin']);
      });

      it('treats an empty operation security as no security', async () => {
        expect(
          await loadScopes({
            rootSecurity: [{ sdx: ['sdpr:case:read'] }],
            operationSecurity: [],
          })
        ).toEqual([]);
      });

      it('lists no scopes when no security applies anywhere', async () => {
        expect(await loadScopes({})).toEqual([]);
      });
    });
  });
});
