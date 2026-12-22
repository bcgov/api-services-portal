import type { GatewayKey } from '../../clients/gateway-admin/index.js';
import type { RuntimeGroup } from '../../clients/sdx-member/index.js';
import { UnprocessableEntityError } from '../../errors/api-errors.js';
import type { GatewayAdminService } from '../gateway-admin-service.js';
import { jwkFromPublicPem, parseJwk } from './sdx-keys-crypto.js';
import { edgeKeySetName } from './utils.js';

function signingAlgorithm(key: GatewayKey, keySet: string) {
  let jwk;
  try {
    jwk = key.pem?.public_key
      ? jwkFromPublicPem(key.pem.public_key)
      : parseJwk(key.jwk);
  } catch {
    throw new UnprocessableEntityError(`Invalid edge public key in ${keySet}`);
  }
  if (jwk?.kty === 'EC' && jwk.crv === 'P-384') return 'ES384';
  if (jwk?.kty === 'EC' && jwk.crv === 'P-256') return 'ES256';
  throw new UnprocessableEntityError(
    `Unsupported edge signing key in ${keySet}`
  );
}

/** trust-sign and token-exchange use the same mounted edge key. */
export async function resolveEdgeAlgorithm(
  admin: Pick<GatewayAdminService, 'getKeys'> | undefined,
  runtime: RuntimeGroup,
  upgrades:
    | { sign?: { alg?: string }; tokenExchange?: { algorithm?: string } }
    | undefined,
  action?: string
): Promise<string | undefined> {
  if (
    action === 'delete' ||
    (!Object.hasOwn(upgrades ?? {}, 'sign') &&
      !Object.hasOwn(upgrades ?? {}, 'tokenExchange'))
  ) {
    return undefined;
  }
  const sign = upgrades?.sign?.alg;
  const exchange = upgrades?.tokenExchange?.algorithm;
  if (sign && exchange && sign !== exchange) {
    throw new UnprocessableEntityError(
      'Edge signing and token exchange must use the same algorithm'
    );
  }
  const requested = sign || exchange;
  const { name, environment } = runtime;
  if (!admin || !name || !environment) {
    throw new UnprocessableEntityError(
      'Cannot look up the edge signing key without a gateway client, runtime group and environment'
    );
  }
  const gateway = runtime.gatewayId || `sdx-rg-${name}`;
  const keySet = edgeKeySetName(name, environment);
  const result = await admin.getKeys(
    gateway,
    environment,
    `ns.${gateway}.key-${name}-${environment}`,
    keySet
  );
  const keys = [
    ...result.keys,
    ...result.key_sets.flatMap((set) => set.keys ?? []),
  ];
  // Keep the legacy default when provisioning routes before key registration.
  if (!keys.length) return requested || 'ES256';

  const algorithms = new Set<string>(
    keys.map((key) => signingAlgorithm(key, keySet))
  );
  if (requested) {
    if (!algorithms.has(requested)) {
      throw new UnprocessableEntityError(
        `${requested} does not match a published key in ${keySet}`
      );
    }
    return requested;
  }
  // During rotation only the runtime knows which private key is mounted.
  if (algorithms.size > 1) {
    throw new UnprocessableEntityError(
      `Mixed curves in ${keySet}. Set upgrades.sign.alg or upgrades.tokenExchange.algorithm to match the mounted edge key.`
    );
  }
  return [...algorithms][0];
}
