# Provisioner API

The provisioner API will dispatch resources to the appropriate provider.

Additionally, it will provide APIs for retrieving information from SDX to support provider workflows.

It will use client credentials to get tokens for accessing APS, SDX, GWA and CSS.

Resources supported:

- APS
  - Product
  - Application
  - ServiceAccess
  - ConsumerLabels
  - Activity

- SDX
  - Subsystem
  - OpenAPISpec

- GWA
  - GatewayService
  - GatewayKeySet
  - GatewayKey
  - GatewayConsumer

- CSS
  - IntegrationAllowedServices

## Stack

- **Fastify 5** — HTTP server
- **@fastify/swagger** — emits an **OpenAPI 3.1** document
- **@scalar/fastify-api-reference** — serves Scalar API Reference at `/docs` (renders OpenAPI 3.1 callbacks and webhooks with full body/response detail, unlike Swagger UI)
- **TypeBox** + `@fastify/type-provider-typebox` — single source of truth for runtime validation and TS types
- Webhooks and callbacks are wired into the OpenAPI document

## Run with Docker

The repo ships a multi-stage `Dockerfile` (Node 24 LTS Alpine, non-root `node` user, runtime image contains only production dependencies).

```bash
docker build -t provisioner-api:dev .
docker run --rm -p 3000:3000 provisioner-api:dev
```

Configurable at runtime via env vars:

| Var        | Default      | Purpose                          |
| ---------- | ------------ | -------------------------------- |
| `PORT`     | `3000`       | Listen port inside the container |
| `HOST`     | `0.0.0.0`    | Listen address                   |
| `NODE_ENV` | `production` | Set by the image                 |

Override examples:

```bash
docker run --rm -p 8080:8080 -e PORT=8080 provisioner-api:dev
docker run --rm -p 3000:3000 --env-file .env provisioner-api:dev
```

## Run from source (local dev)

```bash
set -a; source .env; set +a;
npm install
npm run dev | npx pino-pretty
```

## Endpoints

Routes are served under the OpenAPI server prefix `/ds/api/sdxpro/v1`:

- `GET  /ds/api/sdxpro/v1/subsystems`
- `GET  /ds/api/sdxpro/v1/subsystems/{id}/allowed-services`
- `POST /ds/api/sdxpro/v1/subsystems/{id}/access-requests`
  - declares the `provisionAllowedServices` callback (`PUT` to the partner)
  - `clientId` identifies one OAuth client for the integration across every environment; mixed client IDs are rejected with `409 Conflict`

### R1 access migration prerequisite

Before enabling the R1 integration-access callback, complete the APS-4992 audit and migration of legacy connection records so every `requesterDetails` object has an explicit `scopes` array. Submission, apply, and revocation callback paths intentionally fail closed when scope data is missing or malformed. Complete this migration before enabling callbacks so an invalid legacy row cannot produce an incomplete authoritative snapshot and unintentionally revoke access.

After APS-4992 is deployed, backfill the Kong consumer identity before enabling strict token matching:

1. Run `npm run datafix:aps-4994` and review the dry-run output. Each active R1 subsystem/environment must produce exactly one consumer whose `username` and `custom_id` match the OAuth client ID selected from the latest connection record.
2. Resolve every reported mismatch. The command does not publish gateway changes without `--apply`.
3. Run `npm run datafix:aps-4994 -- --apply` to re-provision one representative active connection per subsystem/environment.
4. Re-run the dry run and require `failed: 0` before APS-4995 enables strict `azp`-to-`custom_id` matching.

Deploy APS-4995 and APS-5006 only after APS-4992, APS-4994, and the
required Kong plugin changes are live. The APS-5006 plugin schema must be
available before the provisioner emits `target_privacy_zone_scope`. In each
target Keycloak realm, permit the SDX token-exchange client to request every
provider privacy-zone client scope used by that realm. Then use the enforcement
migration as the release gate:

1. Run `npm run datafix:aps-4995` without arguments. It previews every active,
   approved R1 connection and verifies strict consumer `azp`/`custom_id`
   matching, subsystem ACL enforcement, consumer-edge token exchange with
   verified-subject scope transfer and the authoritative target provider
   privacy-zone scope, provider JWT verification, and the absence of
   provider-edge token exchange.
2. Resolve every reported configuration or preview failure. The command does
   not publish gateway changes without `--apply`.
3. During the controlled cutover, run
   `npm run datafix:aps-4995 -- --apply` to reprovision each validated active
   R1 connection with the canonical policy-managed settings.
4. Re-run the dry run and require `failed: 0` before enabling the release.

Docs and spec:

- `http://localhost:3000/docs` — Scalar API Reference
- `http://localhost:3000/docs/openapi.json` — raw OpenAPI 3.1 JSON
- `http://localhost:3000/docs/openapi.yaml` — raw OpenAPI 3.1 YAML

## Upstream clients

Four authenticated HTTP clients are available on `app.clients`:

| Client | Auth                                           | Env-var prefix |
| ------ | ---------------------------------------------- | -------------- |
| `aps`  | OIDC client-credentials with `private_key_jwt` | `APS_`         |
| `sdx`  | OIDC client-credentials with `private_key_jwt` | `SDX_`         |
| `gwa`  | OIDC client-credentials with `private_key_jwt` | `GWA_`         |
| `css`  | OIDC client-credentials with `private_key_jwt` | `CSS_`         |

Built on [`oauth4webapi`](https://github.com/panva/oauth4webapi) + [`jose`](https://github.com/panva/jose) (web-standard fetch, no legacy deps). Tokens are cached in-memory until 30 seconds before `expires_in`, with single-flight refresh.

See `.env.example` for the full env-var contract. Each prefix needs `*_BASE_URL`, `*_TOKEN_URL`, `*_CLIENT_ID`, `*_JWK_PATH` pointing at a standard JWK JSON file holding the private signing key used for the `private_key_jwt` client assertion. Optional: `*_KEY_ALG` (defaults to the JWK's `alg`, then `RS256`), `*_KID` (defaults to the JWK's `kid`), `*_SCOPE`, `*_AUDIENCE`.

For CSS specifically, `CSS_CLIENT_ID` doubles as the feature switch: if it (or any other `CSS_*` variable) is left unset, the `css` client stays unconfigured and `CommonSsoService` skips CSS dispatch with a warning instead of failing the request.

The JWK file is a standard JSON Web Key containing a private key (it must include the `d` parameter); symmetric keys are rejected. A matching public JWK is registered with the authorization server for `private_key_jwt` verification.

Usage in a route:

```ts
const res = await app.clients.aps.fetch('/products');
const products = await res.json();
```

If env vars are missing for a given client, the app still starts; calls to that client throw a clear `not configured: missing X, Y` error.

## Run the unit tests

```bash
npm test                                  # discovers every src/**/*.test.ts
npx tsx --test src/path/to/file.test.ts   # single file
```

Tests are co-located with the code they cover as `*.test.ts` and use the built-in
`node:test` runner with `node:assert/strict`. No registration is needed: new test
files are picked up automatically. CI runs the suite on pull requests that touch
`provisioner-api/` and before every provisioner image build.

## Generate and lint the spec

```bash
npm run spec:yaml   # writes openapi.yaml
npm run spec:json   # writes openapi.json
npm run lint:spec   # regenerates openapi.yaml and runs Spectral (fails on warn)
```

## P2P R1 security configuration

R1 environments require `sdx_token_exchange_client_id`, `sdx_trusted_issuers`,
`client_runtime_override`, and exactly one token-exchange endpoint mode:

- **Legacy:** `sdx_token_exchange_token_url` retains its existing single-endpoint
  behavior. Existing single-issuer environments need no configuration change.
- **Issuer mapping:** `sdx_token_exchange_endpoints` selects the endpoint using
  the exact `iss` claim already verified by jwt-keycloak. For example:

```json
{
  "sdx_token_exchange_client_id": "p2p-rg-pzgw",
  "sdx_trusted_issuers": [
    "https://dev.loginproxy.gov.bc.ca/auth/realms/standard",
    "https://test.loginproxy.gov.bc.ca/auth/realms/standard"
  ],
  "sdx_token_exchange_endpoints": [
    {
      "issuer": "https://dev.loginproxy.gov.bc.ca/auth/realms/standard",
      "token_endpoint": "https://dev.loginproxy.gov.bc.ca/auth/realms/standard/protocol/openid-connect/token"
    },
    {
      "issuer": "https://test.loginproxy.gov.bc.ca/auth/realms/standard",
      "token_endpoint": "https://test.loginproxy.gov.bc.ca/auth/realms/standard/protocol/openid-connect/token"
    }
  ]
}
```

Mapping mode rejects blank or malformed URLs, credentials/fragments, duplicate
issuers, unmapped trusted issuers, extra untrusted issuers, and endpoints outside
their corresponding issuer's origin/path. Issuer strings are preserved exactly;
case and trailing slashes are significant during token matching. Mapping entries
are sorted by issuer for stable generated configuration. HTTP is accepted for
local test servers; deployed environments use HTTPS.

Do not supply both endpoint modes. Neither mode falls back to the provisioner's
control-plane `oauth_token_url`. The edge exchange client is also separate from
the provisioner/GWA `client_id`. In mapping mode the plugin uses the selected
endpoint for both the client-assertion audience and the HTTP request. Missing,
malformed, or unmapped verified issuers fail before any exchange request.

The provisioner validates mappings when loading the environments file and again
in R1 preflight. R1 takes security settings from the environment and authoritative
service catalog. Connection customization cannot remove required upgrades,
replace the mapping, or enable provider-edge token exchange. Application scopes
come from the environment's managed catalog and the verified subject token;
the target privacy-zone scope comes from the provider subsystem.

### Migration and rollback

Deploy the compatible Kong plugin first, then this provisioner, then enable
mappings. Restart the provisioner after changing the mounted environments file;
it caches configuration for its lifetime. Existing routes must be previewed and
reapplied through the normal connection workflow to receive mappings.

An existing connection using an otherwise canonical legacy `tokenEndpoint`
matching an approved mapping endpoint can be upgraded to the complete
`tokenEndpoints` list. Its client ID and target privacy-zone scope must still
match; missing or conflicting managed settings remain rejected. The upgrade
retains an existing valid audience and refreshes catalog scopes. It never leaves
the generated plugin in legacy mode when its environment uses mappings. Keep
pre-migration connection snapshots for rollback.

To roll back, restore the legacy environment configuration and connection
snapshots, restart the provisioner, and reapply the routes while the compatible
binaries are still deployed. Confirm no route uses `token_endpoints` before
reverting the plugin. A mapped connection is not automatically downgraded.

The internal terminology is P2P. Existing `sdx_` keys, `SDX.R1.00` policy ID,
gateway-pattern IDs, headers, and error codes remain compatibility contracts.
No Common SSO code, realm, client, scope, deployment, or JWKS change is required.
The exchange private key remains in the edge certificate mount, never this JSON.

## Partner listener (APS-4927)

Startup now creates two independent Fastify applications. `PORT` (default 3000)
serves Portal resource/connection, pattern, gateway and runtime-group operations.
`PARTNER_PORT` (default 3001) serves only `/v1/integrations/*` and
`/v1/resource-servers`. Both use `HOST` (default `0.0.0.0`). Do not route the
public hostname to `PORT`. Compose exposes the partner listener on loopback port
3031 and leaves the existing Portal port mapping intact.

Set these values through the established environment/secret mechanism before
starting either listener (Compose uses `local/provisioner/.env.local`):

| Variable | Required value |
| --- | --- |
| `PARTNER_JWT_ISSUER` | Exact trusted issuer claim |
| `PARTNER_JWT_AUDIENCE` | Intended SDX partner API audience |
| `PARTNER_JWT_JWKS_URL` | Trusted HTTPS JWKS endpoint |
| `PARTNER_JWT_REQUIRED_SCOPE` | Optional required OAuth scope; empty for the CSS partner integration |

The partner listener validates RS256 signatures, issuer, audience, expiry and
required `exp`, `iat`, `sub` claims using `jose` remote JWKS retrieval/cache.
Scope validation applies only when `PARTNER_JWT_REQUIRED_SCOPE` is nonempty.
Missing/invalid tokens return 401 with a Bearer challenge; missing a configured
scope returns 403. Missing issuer/audience/JWKS settings or a non-HTTPS JWKS URL prevent startup. No
production issuer/scope or role mapping has been assumed: CSS must confirm these
settings and the RS256 contract. The scope grants access across integrations;
per-integration caller restrictions require an agreed claim mapping.

The partner OpenAPI document is produced by `npm run spec`; use
`npm run spec -- --internal` for the Portal contract. Offline spec generation
uses example authentication configuration and never starts a listener.

CSS receives `PUT /requests/{integrationId}/p2p-allowed-access` with the approved
grant payload. Non-2xx and transport failures map to 502; this change adds no
callback retries. Confirm replacement/idempotency and retry semantics with CSS.

Validation:

```sh
# In provisioner-api, using Node 22+ and installed dependencies:
npm run typecheck
node --import tsx --test $(rg --files src -g '*.test.ts')
# In e2e, with both packages' dependencies and Cypress installed:
npx cypress run --config-file cypress.config.ts --spec "cypress/tests/25-common-sso/*.cy.ts" --browser electron --headless
```

The specs under `e2e/cypress/tests/25-common-sso` are grouped into five files:
`discovery-and-access.cy.ts`, `authentication-and-contract.cy.ts`,
`access-requests.cy.ts`, `stale-grants.cy.ts`, and `callbacks.cy.ts`.
Shared fixtures, URLs and assertions are in `helpers.ts`; the existing CSS
Cypress configuration discovers all five specs.

The standalone Cypress suite starts the real partner HTTP app against a stateful
mock SDX catalog/connection store, Feed endpoint and CSS callback receiver. It
covers all four APIs, dev/test isolation, submission validation before writes,
repeated submissions, simulated approval/rejection, and callback delivery through
the real consumer-access pattern and CSS dispatcher. The mock changes stored
approval state to simulate SDX approval; it does not execute the Portal approval
UI, upstream OAuth, Cedar approval policy or GWA provisioning.

Cases include missing/invalid/expired tokens, wrong issuer/audience/scope on each
API; missing services, stale request versions and invalid scopes; services,
providers, environments and scope definitions changed after submission; removed
catalog versions; resubmission requiring reapproval; rejected/inactive grants;
CSS 200/202/204 acknowledgements, non-2xx replies and transport failure. Dispatcher
failures are asserted as failed CSS provider results, rather than fabricated HTTP
responses from the asynchronous callback.

Partner OpenAPI errors are operation-specific and use
`application/problem+json`. Discovery/resource-server APIs advertise
400/401/403/500/502; allowed-services and submission additionally advertise
409. For `GET /integrations/{integrationId}/allowed-services`,
`status=pending` includes services awaiting provider approval and services held
for consumer onboarding in the requested environment. An onboarding hold can
be listed before the integration is registered in SDX. Unknown integrations
without a hold return 400, and `status=approved` still requires registration.
Removed catalog services remain 502 under the existing SDX client error
mapping. CSS callbacks accept any 2xx.

Approved versions stay pinned to the reviewed version; a newer catalog version
is never silently substituted. Resubmitting an old version fails validation;
requesting the current version triggers reapproval. Grants whose approved scopes
are no longer declared, whose provider has changed, or whose catalog has no
usable version return 409 and cannot be dispatched to CSS. These checks also run
when callbacks are built after approval.

Before APSTST deployment, obtain ADR-017 and agree issuer/audience/scope, hostname,
ports and callback contract. Update the deployment's container ports, Service
ports and public Route target together; preserve Portal targeting of the internal
port. No deployment manifests for these resources are present in this repository.
Verify public operations reject missing/wrong/expired tokens, internal operations
are unreachable publicly, both environments remain isolated and an approved
request reaches CSS. Startup failure closes both listeners; existing readiness
probes must be checked against the selected listener during deployment review.

### Silver feature deployment configuration

`.github/workflows/ci-build-provisioner-api.yaml` deploys the checked-in
`.github/helm/provisioner-feature.values.yaml`. This preset contains dev APS
Authz issuer/JWKS settings, audience `sdx-partner-api`, an empty required scope,
internal port 3000, partner port 3001, and startup/readiness/liveness probes.
JWT signature, issuer, audience and expiry validation still apply.

Only the image tag, revision annotation and runtime UID/GID are supplied as Helm
command-line overrides. No configuration renderer or generated values file is
needed. Helm waits up to five minutes for readiness. These values apply to Silver
releases only; Gold's Terraform configuration is separate.

Partner authentication alone does not configure upstream SDX/APS/CSS clients,
private signing keys, Feed, or environment-specific operator/GWA settings. The
existing feature workflow has no bindings for those dependencies; their approved
ConfigMap/Secret/Vault source still needs to be supplied for full integration
verification. A public partner Route must target the named `partner` Service
port; this workflow does not create a public hostname or route the internal
listener publicly.

Render the preset locally from the repository root with a downloaded generic-api
chart and example build overrides:

```sh
helm template provisioner-check /path/to/generic-api.tgz \
  -f .github/helm/provisioner-feature.values.yaml \
  --set-string image.tag=feature-example \
  --set-string podAnnotations.sha=example-revision \
  --set podSecurityContext.fsGroup=10001 \
  --set securityContext.runAsUser=10001
```

R1 environments require `client_runtime_override` (for example `MIN.CITZ.pzgw`).
Both consumer and provider defaults use this identity, and R1 rejects mismatched
values. Configure it in the deployed `ENVIRONMENTS_CONFIG_FILE` before upgrading;
existing R1 connections with a different override must be reviewed and updated.

Connection defaults initialize new requests. When a connection request changes,
preview, diff, and apply evaluate the submitted resources with Cedar without
reapplying defaults or restoring stored managed settings. For example, removing
the required R1 token exchange upgrade produces a policy error before gateway
resources are generated. Valid customizations remain unchanged. Deletion skips
policy evaluation so an invalid connection can still be removed.
