import { createPublicKey } from 'node:crypto';
import type { GatewayKey } from '../../clients/gateway-admin/index.js';
import type { RuntimeGroup } from '../../clients/sdx-member/index.js';
import { BadRequestError } from '../../errors/api-errors.js';
import type { GatewayAdminService } from '../gateway-admin-service.js';

export function organizationKeySetName(
  member: { memberClass: string; memberId: string },
  environment: string
): string {
  const identity = `${member.memberClass}.${member.memberId}`.toLowerCase();
  return `sdx.org.${identity}.${environment}`;
}

function hasUsablePublicKey(key: GatewayKey): boolean {
  if (typeof key.kid !== 'string' || key.kid.trim() === '') return false;

  try {
    if (
      typeof key.pem?.public_key === 'string' &&
      key.pem.public_key.trim() !== ''
    ) {
      createPublicKey(key.pem.public_key);
      return true;
    }
    if (key.jwk) {
      const jwk = typeof key.jwk === 'string' ? JSON.parse(key.jwk) : key.jwk;
      createPublicKey({ key: jwk, format: 'jwk' } as any);
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

/** Counter-signing requires a usable organization key in the selected environment. */
export async function requireOrganizationSigning(
  gatewayAdmin: GatewayAdminService | undefined,
  member: { memberClass: string; memberId: string },
  runtime: RuntimeGroup
): Promise<void> {
  const identity = `${member.memberClass}.${member.memberId}`.toLowerCase();
  if (!gatewayAdmin) {
    throw new BadRequestError(
      'Cannot validate organization signing configuration'
    );
  }
  if (!runtime.name || !runtime.environment) {
    throw new BadRequestError(
      'Cannot validate organization signing configuration without a runtime group name and environment'
    );
  }

  const keySetName = organizationKeySetName(member, runtime.environment);
  const result = await gatewayAdmin.getKeys(
    `sdx-o-${member.memberClass}-${member.memberId}`.toLowerCase(),
    runtime.environment,
    undefined,
    keySetName
  );
  const keys = [
    ...result.keys,
    ...result.key_sets.flatMap((set) => set.keys ?? []),
  ];
  const ready = keys.some(hasUsablePublicKey);
  if (!ready) {
    throw new BadRequestError(
      `Counter-sign requires organization signing for ${identity} on runtime group '${runtime.name}' in '${runtime.environment}'. Publish an organization key with a kid and valid PEM or JWK public key in that environment before enabling counter-sign.`
    );
  }
}
