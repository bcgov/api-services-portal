# Upload an SDX OAS service

Send the OpenAPI document as the complete request body to:

```text
PUT /ds/api/sdx/v1/organizations/{org}/oas-services?subsystem={subsystem}&environment={environment}
```

`environment` must be one of the server's configured `SDX_ENVIRONMENTS` labels.
An optional `upstreamUrl` query parameter overrides the service upstream URL.
The caller requires `System.Manage` or `Subsystem.Manage` for the target resource.

| Content-Type | Request body |
| --- | --- |
| `application/json` | A JSON OpenAPI object, serialized once |
| `application/yaml` | Raw UTF-8 YAML document text |
| `application/octet-stream` | Raw UTF-8 JSON or YAML document bytes (also supported for existing clients) |

UTF-8 charset parameters are accepted. The maximum body size is 300 KiB,
including for octet-stream uploads. Multipart form uploads are not supported.
Do not wrap YAML or raw JSON text in a JSON string.

```bash
curl --fail-with-body -X PUT \
  -H "Authorization: Bearer ${API_KEY}" \
  -H 'Content-Type: application/yaml' \
  --data-binary @service.yaml \
  "${BASE_URL}/organizations/${ORG}/oas-services?subsystem=${SUBSYSTEM}&environment=${ENVIRONMENT}"
```

For a JSON file, use `Content-Type: application/json` with `--data-binary @service.json`.
In Swagger UI (`/ds/api/sdx/v1/console`), select the matching request media type:
paste a JSON object or YAML document, or select a file for octet-stream.

The member API client accepts either a JSON object or raw document text:

```typescript
await client.createOASService(org, { subsystem, environment }, openApiObject);
await client.createOASService(
  org,
  { subsystem, environment, upstreamUrl },
  yamlText,
  'application/yaml'
);
```

Unsupported or missing content types return **415**. Empty, malformed, or invalid
OpenAPI documents return **422**. Documents exceeding the limit return **413**.

The media-specific request schemas live in `src/tsoa-sdx-v1.json`, using TSOA's
recursive spec merge. Regenerate with `npm run tsoa-build-sdx-v1` in `src`;
the generated spec and routes are not checked in. Upload parsing is installed
by `configureApiBodyParsing` before the parent Express JSON parser. Keep that
ordering when changing server initialization.
