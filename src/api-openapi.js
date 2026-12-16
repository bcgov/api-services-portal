const fs = require('fs');
const express = require('express');
const YAML = require('js-yaml');
const { ValidateError } = require('@tsoa/runtime');
const swaggerUi = require('swagger-ui-express');
const getRawBody = require('raw-body');
const { Logger } = require('./logger');

const { Readable } = require('stream');

var options = {
  explorer: false,
};

const { Register } = require('./controllers/ioc/registry');
const { UnauthorizedError } = require('express-jwt');
const { ForbiddenError } = require('./auth/forbidden-error');
const { ConflictError } = require('./services/conflict-error');
const { AssertionError } = require('assert');
const { BatchSyncException } = require('./batch/types');
const { UserAssertionError } = require('./services/user-assert');
const {
  IssuerMisconfigError,
  httpStatusForIssuerMisconfig,
  clientMessageForIssuerMisconfig,
} = require('./services/issuerMisconfigError');
const {
  validateSdxEnvironmentsConfig,
} = require('./services/workflow/sdx-environments');

const logger = Logger('dsapi');

class ApiOpenapiApp {
  prepareV1(app) {
    const { RegisterRoutes } = require('./controllers/v1/routes');
    const specFile = fs.realpathSync('controllers/v1/openapi.yaml');
    const spec = fs.readFileSync(specFile);

    RegisterRoutes(app);

    app.get('/ds/api/openapi.yaml', (req, res) => {
      res.setHeader('Content-Type', 'application/yaml');
      res.send(spec);
    });
  }

  validateConfig() {
    const validationApiUrl = process.env.OAS_VALIDATION_API_URL;
    if (!validationApiUrl) {
      throw new Error('OAS_VALIDATION_API_URL is required');
    }
    assertHttpUrl('OAS_VALIDATION_API_URL', validationApiUrl);

    const sdxUiUrl = process.env.SDX_UI_URL;
    if (!sdxUiUrl) {
      throw new Error('SDX_UI_URL is required');
    }
    assertHttpUrl('SDX_UI_URL', sdxUiUrl);

    // SDX_ENVIRONMENTS limits the environments an OAS service can be uploaded to
    validateSdxEnvironmentsConfig();
  }

  prepareV2(app) {
    const { RegisterRoutes: V2Register } = require('./controllers/v2/routes');
    const specFile = fs.realpathSync('controllers/v2/openapi.yaml');
    const specObject = YAML.load(fs.readFileSync(specFile));

    /*
      The 'tokenUrl' should be set with the 'OIDC_ISSUER' = '/protocol/openid-connect/token'

      securitySchemes:
        jwt:
            type: oauth2
            description: 'Authz Client Credential'
            flows:
                clientCredentials:
                    tokenUrl
    */
    specObject.components.securitySchemes.jwt.flows.clientCredentials.tokenUrl = `${process.env.OIDC_ISSUER}/protocol/openid-connect/token`;

    specObject.components.securitySchemes.openid.openIdConnectUrl = `${process.env.OIDC_ISSUER}/.well-known/openid-configuration`;

    V2Register(app);

    app.get('/ds/api/v2/openapi.yaml', (req, res) => {
      res.setHeader('Content-Type', 'application/yaml');
      res.send(YAML.dump(specObject));
    });

    app.use(
      '/ds/api/v2/console',
      swaggerUi.serveFiles(specObject, options),
      swaggerUi.setup(specObject)
    );
  }

  prepareV3(app) {
    const { RegisterRoutes: V3Register } = require('./controllers/v3/routes');
    const specFile = fs.realpathSync('controllers/v3/openapi.yaml');
    const specObject = YAML.load(fs.readFileSync(specFile));

    specObject.components.securitySchemes.jwt.flows.clientCredentials.tokenUrl = `${process.env.OIDC_ISSUER}/protocol/openid-connect/token`;

    specObject.components.securitySchemes.openid.openIdConnectUrl = `${process.env.OIDC_ISSUER}/.well-known/openid-configuration`;

    V3Register(app);

    app.get('/ds/api/v3/openapi.yaml', (req, res) => {
      res.setHeader('Content-Type', 'application/yaml');
      res.send(YAML.dump(specObject));
    });

    app.use(
      '/ds/api/v3/console',
      swaggerUi.serveFiles(specObject, options),
      swaggerUi.setup(specObject)
    );
  }

  prepareSDXV1(app) {
    const {
      RegisterRoutes: SDXV1Register,
    } = require('./controllers/sdx/v1/routes');
    const specFile = fs.realpathSync('controllers/sdx/v1/openapi.yaml');
    const specObject = YAML.load(fs.readFileSync(specFile));

    specObject.components.securitySchemes.jwt.flows.clientCredentials.tokenUrl = `${process.env.OIDC_ISSUER}/protocol/openid-connect/token`;

    specObject.components.securitySchemes.openid.openIdConnectUrl = `${process.env.OIDC_ISSUER}/.well-known/openid-configuration`;

    SDXV1Register(app);

    app.get('/ds/api/sdx/v1/openapi.yaml', (req, res) => {
      res.setHeader('Content-Type', 'application/yaml');
      res.send(YAML.dump(specObject));
    });

    app.use(
      '/ds/api/sdx/v1/console',
      swaggerUi.serveFiles(specObject, options),
      swaggerUi.setup(specObject)
    );
  }

  prepareMiddleware({ keystone }) {
    logger.debug('Preparing API OpenAPI Middleware');
    this.validateConfig();
    const app = express();

    // This middleware causes the proxy middleware to block, so am going to limit it to just
    // the APIs themselves.  This is really just for the sdx/v1 API for uploading a service
    app.use('/ds/api/sdx/v1', async (req, _res, next) => {
      try {
        // Skip if there's no body or stream isn't readable
        if (!Readable.isReadable(req) || req.readableEnded) {
          return next();
        }

        const buf = await getRawBody(req, {
          length: req.headers['content-length'],
        });
        req.rawBody = buf;
        // re-push the data back so body-parser can still read it
        req.push(buf);
        req.push(null);
        next();
      } catch (err) {
        logger.error('Error in raw body parsing middleware: ', err);
        next(err);
      }
    });

    app.use(express.json());

    Register(keystone);

    this.prepareV3(app);
    this.prepareV2(app);
    this.prepareV1(app);
    this.prepareSDXV1(app);

    // RFC 8631 service-desc link relation
    // https://datatracker.ietf.org/doc/html/rfc8631
    app.get('/ds/api', (req, res) => {
      res.setHeader('Link', '</ds/api/v3/openapi.yaml>; rel="service-desc"');
      res.status(204).end();
    });

    app.use(function errorHandler(err, req, res, next) {
      if (err instanceof UnauthorizedError) {
        return res.status(err.status).json({
          code: err.code,
          message: err.message,
        });
      } else if (err instanceof ForbiddenError) {
        return res.status(err.status).json({
          code: err.code,
          message: err.message,
        });
      } else if (err instanceof ConflictError) {
        return res.status(err.status).json({
          code: err.code,
          message: err.message,
        });
      } else if (err instanceof IssuerMisconfigError) {
        const errmsg = JSON.parse(err.message);
        logger.warn(`Caught Misconfig Error for ${req.path}: %j`, errmsg);
        return res.status(httpStatusForIssuerMisconfig(errmsg)).json({
          code: 'misconfig_error',
          message: clientMessageForIssuerMisconfig(errmsg),
        });
      } else if (err?.name === 'OpenAPISpecValidationError' && err?.result) {
        logger.warn(
          `Caught OpenAPI Spec Validation Error for ${req.path}:`,
          err.message,
          err.fields
        );
        logger.error('OpenAPI Spec Validation Error: ', err.result);
        return res.status(422).json({
          code: 'validation_error',
          message: err?.message,
          fields: err?.fields,
          validation: err?.result,
        });
      } else if (
        err?.name === 'OpenAPISpecValidationServiceUnavailableError'
      ) {
        logger.error(
          `Caught OpenAPI Spec Validation Service Unavailable Error for ${req.path}:`,
          err.message
        );
        return res.status(503).json({
          code: 'validation_service_unavailable',
          message: 'OAS validation service unavailable',
        });
      } else if (err instanceof ValidateError) {
        logger.error(
          `Caught Validation Error for ${req.path} '%s' %j`,
          err.message,
          err.fields
        );
        return res.status(422).json({
          code: 'validation_error',
          message: err?.message,
          fields: err?.fields,
        });
      } else if (
        err instanceof AssertionError ||
        err instanceof UserAssertionError
      ) {
        // For some reason `message` is what the `stack` is normally
        // so just grab the first line and return that
        const response = {
          message: 'Failed an assertion',
        };
        try {
          logger.warn('Error message %s', err.message);
          // workaround until we get all AssertionError migrated to UserAssertionError
          response.message = err.message.split('\n')[0];
        } catch (e) {
          logger.warn('Failed to parse error message %s', e);
        }
        return res.status(422).json(response);
      } else if (err instanceof SyntaxError) {
        logger.error(err);
        logger.error('Syntax Error PATH: %s', req.path);
        return res.status(422).json({
          message: 'Syntax Error Parsing JSON',
        });
      } else if (err instanceof BatchSyncException) {
        logger.error(err);
        logger.error('BatchSync PATH: %s', req.path);
        return res.status(400).json(err.result);
      } else if (err instanceof Error) {
        logger.error(err);
        logger.error('Error PATH: %s', req.path);
        return res.status(500).json({
          message: 'Internal Server Error',
        });
      }
      next();
    });

    return app;
  }
}

function assertHttpUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must be an absolute http(s) URL`);
  }
}

module.exports = {
  ApiOpenapiApp,
};
