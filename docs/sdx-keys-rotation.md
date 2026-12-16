# Runtime-group key rotation

This document describes how `sdx-keys.r1` publishes, rotates, and retires
runtime-group (edge) signing keys, and the ordered operational steps required
for a safe overlap rotation.

## Contract

`PUT /ds/api/sdx/v1/organizations/{org}/patterns/sdx-keys.r1?action={preview|diff|apply|delete}`

Query `action` is unchanged:

| Query action | Meaning |
| --- | --- |
| `preview` / `diff` | Evaluate without applying (diff is a GWA dry-run) |
| `apply` | Publish the generated key resources |
| `delete` | Delete the **entire** key qualifier (key set + all keys) |

An optional body parameter `operation` selects a targeted, state-aware update.
When `operation` is omitted on a **runtime group**, the pattern defaults to
`add` (random kid, current keyset). Org and subsystem callers that omit
`operation` still publish a single key named `{name}:0` with kid `{urn}:0`.

| `parameters.operation` | Effect |
| --- | --- |
| `add` | Append a public key. Retries that present the same public key are idempotent. |
| `rotate` | Append a replacement public key and **retain** existing keys for overlap. |
| `replace` | Atomically swap `targetKid` for the incoming public key. |
| `delete` | Remove only `targetKid`. Refuses if it is the last remaining key. |

`targetKid` is required for `replace` and `delete`. `publicKeyPem` or a single
`certificatePem` entry is required for `add`, `rotate`, and `replace`.

Do not combine query `action=delete` with `operation`. Query `delete` wipes the
qualifier; targeted deletion is `action=apply` with `operation=delete`.

New kids for runtime groups are `{urn}:{8-hex}` (first eight hex digits of a
UUID, unique within the keyset). A caller may still supply a full
`urn:ca:bc:sdx:edge:…` kid to address an existing key. Org and subsystem
publishes that omit `operation` keep `{urn}:0`.

The provisioner fetches the current keyset from the Kong control plane through
GWA (`GET /v2/namespaces/{namespace}/keys`) and emits the **complete** desired
state. The apply response includes structured, non-secret `changes`:

```json
{
  "operation": "rotate",
  "added": [{ "kid": "urn:ca:bc:sdx:edge:myrg:dev:8875a149", "name": "sdx.keys.myrg.dev.edge:8875a149" }],
  "removed": [],
  "retained": [{ "kid": "urn:ca:bc:sdx:edge:myrg:dev:0", "name": "sdx.keys.myrg.dev.edge:0" }]
}
```

Catalog activity records `added` / `rotated` / `replaced` / `removed` /
`published` with the affected kids. Public and private key material is never
written to activity blobs beyond the existing GWA deck output.

## Active kid at the data plane

`trust-sign` (and `token-exchange`) resolve the JWT `kid` by matching the
mounted private key’s public half against the Kong keyset named in
`config.keyset_name`. Explicit `config.keyid` / `config.key_id` remains
supported as a rollback path for those plugins.

Resolution fails closed when zero or more than one keyset entries match.
Keyset order is not used.

P2P `trust-kms` counter-signing uses the same mounted gateway signing key with
`backend: local`. It resolves the counter-signature `kid` by uniquely matching
that key’s public half against the environment-scoped organization keyset in
`config.keyset_name`; it no longer accepts a fixed `config.key_id`.

The `sdx-p2p-consumer.r1` and `sdx-p2p-provider.r1` patterns generate this new
contract. The older `sdx-service.r1` and `sdx-service-ops.r1` `counter_sign`
paths are outside the P2P contract and still generate `key_id`. Do not enable
those paths with the updated `trust-kms` schema until that follow-up work is
complete.

## P2P counter-signing deployment

Deploy the compatible `trust-kms` plugin before or with the Portal pattern
changes. Existing counter-sign plugin configurations using `key_id` are not
migrated in place; delete and recreate the affected connection so the Portal
generates `backend: local` and the environment-scoped `keyset_name`.

Before the first production client, delete and recreate is also the migration
strategy for a stored connection whose historical defaults contain
`counterSign`. Connection deletion deliberately skips the new organization
signing prerequisite. Recreated R1 connections omit counter-signing until it is
explicitly selected. A bulk migration strategy is required once production
client data must be preserved.

## Rotation procedure (runtime group)

1. Create a one-time CA token:
   `POST /organizations/{org}/runtime-groups/{name}/environments/{env}/tokens`
2. Stage a **new** runtime-group key without restarting Kong
   (`bootstrap.stageSecret=true`). The chart Job generates the key and CSR,
   signs with the one-time token (`step ca sign`), and stores only `tls.crt`
   and `tls.key` on `{release}-client-next`.
3. Extract `tls.crt` from that Secret and publish it as `certificatePem`
   while retaining the old key:

   ```
   kubectl get secret ${RELEASE}-client-next \
     -o jsonpath='{.data.tls\.crt}' | base64 -d
   ```

   ```
   PUT .../patterns/sdx-keys.r1?action=apply
   { "parameters": { "runtimeGroupName", "environment", "operation": "rotate", "certificatePem": ["..."], "caCerts": "..." } }
   ```

4. Verify the JWKS at
   `{operator_edge_url}keysets/sdx.edge.{rg}.{env}/.well-known/jwks.json`
   contains **both** kids.
5. Promote the staged secret to the live client/server secrets and perform a
   rolling restart (`rotation.promote=true` on the sdx-edge chart).
6. Verify a signed `X-Edge-Token` now carries the new random `kid`, matching
   the mounted private key.
7. Wait through the verifier grace period (`iss_key_grace_period`, default
   300s on `trust-verify-signature`).
8. Remove the old kid:

   ```
   PUT .../patterns/sdx-keys.r1?action=apply
   { "parameters": { "runtimeGroupName", "environment", "operation": "delete", "targetKid": "<old kid>" } }
   ```

## Recovery and rollback

- If rotate apply succeeds but restart has not happened, traffic still signs
  with the old private key and old kid. Both public keys are in JWKS, so
  verification continues.
- If restart happens before the new public key is published, signing fails
  closed (no JWKS match). Republish with `operation=rotate` or `add`, then
  retry.
- To abandon a staged key before promote: delete `{release}-client-next` and
  leave the live secret unchanged.
- To roll back after promote: restore the previous TLS secret, restart, then
  `operation=delete` the new kid (or `replace` it) once verifiers no longer
  see it.
- Whole-qualifier emergency removal remains query `action=delete` with no
  `operation`.

## Rollout order

1. GWA key-read endpoint (`GET /v2/namespaces/{ns}/keys`)
2. Kong image with automatic kid resolution (`trust-sign` / `token-exchange`)
3. Portal / provisioner `sdx-keys.r1` operations and pattern `keyset_name`
4. Enable random-kid rotations (`operation=add|rotate|…`; omitted runtime-group
   `operation` is `add`)
5. Runtime chart flags for staged secrets and separate restart

Keep explicit `keyid` until every runtime group runs the compatible plugin.
Fixed `:0` org and subsystem publishes remain for legacy callers, but P2P
`trust-kms` no longer assumes that kid.

## Plugin audit

| Plugin | Edge signing key | Kid handling |
| --- | --- | --- |
| `trust-sign` | Yes (`KONG_SIGNING_CERT_KEY` / `private_key_location`) | Resolves via `keyset_name`, or explicit `keyid` |
| `token-exchange` | Yes (same private key) | Resolves via `keyset_name`, or explicit `key_id` |
| `trust-kms` | Yes for P2P local counter-signing | Resolves the unique registered public-key match via `keyset_name`; AWS selects through `aws_alias` |

Do not enable random-kid edge rotation on a data plane whose image still
requires `trust-sign` `config.keyid`.
