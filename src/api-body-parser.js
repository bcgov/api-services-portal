const express = require('express');
const YAML = require('yaml');

const OAS_UPLOAD_PATH = '/ds/api/sdx/v1/organizations/:org/oas-services';
const OAS_UPLOAD_CONTENT_TYPES = [
  'application/json',
  'application/yaml',
  'application/octet-stream',
];

/** Install before any general JSON parser, including Keystone's child apps. */
function configureApiBodyParsing(app) {
  const readDocument = express.raw({ type: () => true, limit: '300kb' });

  app.put(OAS_UPLOAD_PATH, (req, res, next) => {
    // req.is() returns null for empty bodies; inspect the header independently.
    const contentType = (req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!OAS_UPLOAD_CONTENT_TYPES.includes(contentType)) {
      return res.status(415).json({
        code: 'unsupported_media_type',
        message: `Content-Type must be one of: ${OAS_UPLOAD_CONTENT_TYPES.join(
          ', '
        )}`,
      });
    }

    readDocument(req, res, (err) => {
      if (err) {
        if (err.status === 413 || err.status === 415 || err.status === 400) {
          return res.status(err.status).json({
            code: err.status === 413 ? 'payload_too_large' : 'invalid_request',
            message:
              err.status === 413
                ? 'OpenAPI document exceeds 300 KiB'
                : err.message,
          });
        }
        return next(err);
      }

      const document = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const text = document.toString('utf-8');
      let message;
      if (!text.trim()) {
        message = 'No body content found in request';
      } else {
        try {
          const parsed =
            contentType === 'application/json'
              ? JSON.parse(text)
              : YAML.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            message = 'OpenAPI document must be an object';
          }
        } catch (_err) {
          message =
            contentType === 'application/json'
              ? 'Invalid JSON document'
              : 'Invalid YAML or JSON document';
        }
      }
      if (message) {
        return res.status(422).json({
          code: 'validation_error',
          message: 'Invalid input',
          fields: { body: { message } },
        });
      }

      req.rawBody = document;
      next();
    });
  });

  app.use(express.json({ limit: '300kb' }));
}

module.exports = { configureApiBodyParsing };
