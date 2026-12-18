import { isDeepStrictEqual } from 'node:util';
import {
  validateTokenExchangeEndpoints,
  type TokenExchangeEndpoint,
} from '../../../config/token-exchange.js';
import type {
  ResourceScopeEntry,
  ServiceCatalogEntry,
} from '../../../clients/sdx-member/index.js';
import type {
  EnvironmentConfig,
  R1EnvironmentConfig,
} from '../../../config/environments.js';
import {
  BadRequestError,
  InternalError,
  withDetails,
} from '../../../errors/api-errors.js';
import type { PolicyRequesterDetails } from '../types.js';

export interface R1SecurityConfig {
  clientRuntimeOverride: string;
  consumer: {
    token: {
      allowedAud: string;
      allowedIss: string[];
      consumerMatch: true;
      consumerMatchClaim: 'azp';
      consumerMatchClaimCustomId: true;
      consumerMatchIgnoreNotFound: false;
    };
    acl: Record<string, never>;
    tokenExchange: {
      clientId: string;
      tokenEndpoint?: string;
      tokenEndpoints?: TokenExchangeEndpoint[];
      scopes: string[];
      targetPrivacyZoneScope: string;
    };
  };
  provider: {
    token: {
      allowedAud: string;
      allowedIss: string[];
      consumerMatch: false;
    };
  };
}

export interface R1SecurityConfigInput {
  environment: string | undefined;
  environmentConfig: EnvironmentConfig | undefined;
  service: ServiceCatalogEntry;
  requesterDetails: PolicyRequesterDetails | undefined;
  managedApplicationScopes?: string[];
}

/**
 * Builds the security-sensitive R1 pattern settings exclusively from the
 * provisioner's environment configuration and authoritative service catalog.
 * Connection pattern values are intentionally not accepted as input.
 */
export function buildR1SecurityConfig({
  environment,
  environmentConfig,
  service,
  requesterDetails,
  managedApplicationScopes,
}: R1SecurityConfigInput): R1SecurityConfig {
  const environmentName = nonBlank(environment);
  if (!environmentName) {
    throw configurationError(environment, ['environment']);
  }
  if (!environmentConfig) {
    throw configurationError(environmentName, ['environmentConfig']);
  }

  const exchangeClientId = nonBlank(
    environmentConfig.sdx_token_exchange_client_id
  );
  const tokenEndpointValue = nonBlank(
    environmentConfig.sdx_token_exchange_token_url
  );
  const tokenEndpoints = validateTokenExchangeEndpoints(
    environmentConfig.sdx_token_exchange_endpoints,
    environmentConfig.sdx_trusted_issuers,
    environmentConfig.sdx_token_exchange_token_url,
    environmentName
  );
  const configuredIssuers = environmentConfig.sdx_trusted_issuers;
  if (
    Array.isArray(configuredIssuers) &&
    configuredIssuers.some((issuer) => !nonBlank(issuer))
  ) {
    throw withDetails(
      new InternalError(
        `SDX.R1.00 security configuration for environment '${environmentName}' has a blank value in sdx_trusted_issuers`
      ),
      { environment: environmentName, field: 'sdx_trusted_issuers' }
    );
  }

  const runtimeOverride = nonBlank(environmentConfig.client_runtime_override);
  const missing: string[] = [];
  if (!runtimeOverride) missing.push('client_runtime_override');
  if (!exchangeClientId) missing.push('sdx_token_exchange_client_id');
  if (!tokenEndpointValue && !tokenEndpoints)
    missing.push('sdx_token_exchange_token_url');
  if (!Array.isArray(configuredIssuers) || configuredIssuers.length === 0) {
    missing.push('sdx_trusted_issuers');
  }
  if (missing.length > 0) {
    throw configurationError(environmentName, missing);
  }

  if (!/^[A-Z0-9]+\.[A-Z0-9]+\.[a-z0-9]{3,8}$/.test(runtimeOverride!)) {
    throw configurationError(environmentName, [
      'valid client_runtime_override (MEMBER_CLASS.MEMBER_CODE.runtime)',
    ]);
  }

  const r1Environment = environmentConfig as R1EnvironmentConfig;
  const normalizedExchangeClientId = exchangeClientId as string;
  const trustedIssuerUrls = uniqueCanonicalUrls(
    environmentName,
    'sdx_trusted_issuers',
    r1Environment.sdx_trusted_issuers
  );
  const normalizedManagedApplicationScopes = normalizeManagedApplicationScopes(
    environmentName,
    managedApplicationScopes
  );
  let tokenEndpoint: string | undefined;
  if (!tokenEndpoints) {
    const tokenEndpointUrl = parseHttpUrl(
      environmentName,
      'sdx_token_exchange_token_url',
      r1Environment.sdx_token_exchange_token_url!
    );
    if (
      !trustedIssuerUrls.some((issuer) =>
        isEndpointForIssuer(tokenEndpointUrl, issuer)
      )
    ) {
      throw withDetails(
        new InternalError(
          `SDX.R1.00 security configuration for environment '${environmentName}' is contradictory: token endpoint is outside sdx_trusted_issuers`
        ),
        { environment: environmentName, field: 'sdx_token_exchange_token_url' }
      );
    }
    tokenEndpoint = canonicalUrl(tokenEndpointUrl);
  }
  const trustedIssuers = tokenEndpoints
    ? [...r1Environment.sdx_trusted_issuers]
    : trustedIssuerUrls.map(canonicalUrl);

  if (service.environment !== environmentName) {
    throw requestError(
      `Service '${service.name}' belongs to environment '${service.environment}', not '${environmentName}'`,
      environmentName,
      'service.environment'
    );
  }

  const providerAudience = nonBlank(service.subsystem?.clientId);
  if (!providerAudience) {
    throw withDetails(
      new InternalError(
        `SDX.R1.00 service '${service.name}' has no provider subsystem client ID`
      ),
      { environment: environmentName, field: 'service.subsystem.clientId' }
    );
  }

  const providerPrivacyZoneScope = nonBlank(service.subsystem?.privacyZone);
  if (!providerPrivacyZoneScope || /\s/.test(providerPrivacyZoneScope)) {
    throw withDetails(
      new InternalError(
        `SDX.R1.00 service '${service.name}' has no valid provider subsystem privacy-zone scope`
      ),
      { environment: environmentName, field: 'service.subsystem.privacyZone' }
    );
  }

  const requestedPrivacyZoneScope = nonBlank(
    requesterDetails?.service?.privacyZone
  );
  if (!requestedPrivacyZoneScope || /\s/.test(requestedPrivacyZoneScope)) {
    throw requestError(
      'requesterDetails.service.privacyZone is required and must contain exactly one OAuth scope for SDX.R1.00',
      environmentName,
      'requesterDetails.service.privacyZone'
    );
  }
  if (requestedPrivacyZoneScope !== providerPrivacyZoneScope) {
    throw requestError(
      `requesterDetails.service.privacyZone '${requestedPrivacyZoneScope}' does not match authoritative provider '${providerPrivacyZoneScope}'`,
      environmentName,
      'requesterDetails.service.privacyZone'
    );
  }

  const requestedAudience = nonBlank(requesterDetails?.service?.clientId);
  if (!requestedAudience) {
    throw requestError(
      'requesterDetails.service.clientId is required for SDX.R1.00',
      environmentName,
      'requesterDetails.service.clientId'
    );
  }
  if (requestedAudience !== providerAudience) {
    throw requestError(
      `requesterDetails.service.clientId '${requestedAudience}' does not match authoritative provider '${providerAudience}'`,
      environmentName,
      'requesterDetails.service.clientId'
    );
  }

  return {
    clientRuntimeOverride: runtimeOverride!,
    consumer: {
      token: {
        allowedAud: normalizedExchangeClientId,
        allowedIss: trustedIssuers,
        consumerMatch: true,
        consumerMatchClaim: 'azp',
        consumerMatchClaimCustomId: true,
        consumerMatchIgnoreNotFound: false,
      },
      acl: {},
      tokenExchange: {
        clientId: normalizedExchangeClientId,
        ...(tokenEndpoints ? { tokenEndpoints } : { tokenEndpoint }),
        scopes: normalizedManagedApplicationScopes,
        targetPrivacyZoneScope: providerPrivacyZoneScope,
      },
    },
    provider: {
      token: {
        allowedAud: normalizedExchangeClientId,
        allowedIss: trustedIssuers,
        consumerMatch: false,
      },
    },
  };
}

export interface R1ConnectionResources {
  clientResources: Record<string, unknown>;
  serviceResources: Record<string, unknown>;
}

export interface R1SecurityEnforcementOptions {
  requireManagedUpgrades?: boolean;
}

/**
 * Applies the authoritative settings to stored connection resource snapshots.
 * Missing managed settings are expanded for defaults. Validation can require
 * security upgrades to be present so a submitted connection is never repaired
 * before policy evaluation. A supplied setting must already match the
 * canonical value or the request fails closed.
 */
export function enforceR1SecurityConfig(
  input: R1SecurityConfigInput & {
    clientResources: unknown;
    serviceResources: unknown;
  },
  options: R1SecurityEnforcementOptions = {}
): R1ConnectionResources {
  const security = buildR1SecurityConfig(input);
  const clientResources = cloneRecord(input.clientResources);
  const serviceResources = cloneRecord(input.serviceResources);
  const clientPatterns = childRecord(
    clientResources,
    'gatewayPatterns',
    input.environment
  );
  const servicePatterns = childRecord(
    serviceResources,
    'gatewayPatterns',
    input.environment
  );

  const accessPattern = recordOrEmpty(
    clientPatterns['sdx-p2p-consumer-access.r1'],
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer-access.r1'
  );
  if ('integrationClientId' in accessPattern) {
    throw managedSettingError(
      input.environment,
      'clientResources.gatewayPatterns.sdx-p2p-consumer-access.r1.integrationClientId',
      'is not allowed for managed SDX.R1.00 connections'
    );
  }
  clientPatterns['sdx-p2p-consumer-access.r1'] = accessPattern;

  const consumerPattern = existingPattern(
    clientPatterns,
    'sdx-p2p-consumer.r1',
    input.environment
  );
  setManagedSetting(
    consumerPattern,
    'clientRuntimeOverride',
    security.clientRuntimeOverride,
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer.r1.clientRuntimeOverride'
  );
  const consumerUpgrades = recordOrEmpty(
    consumerPattern.upgrades,
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer.r1.upgrades'
  );
  setManagedSetting(
    consumerUpgrades,
    'token',
    security.consumer.token,
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer.r1.upgrades.token',
    options.requireManagedUpgrades
  );
  setManagedSetting(
    consumerUpgrades,
    'acl',
    security.consumer.acl,
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer.r1.upgrades.acl',
    options.requireManagedUpgrades
  );
  setManagedTokenExchange(
    consumerUpgrades,
    'tokenExchange',
    security.consumer.tokenExchange,
    input.environment,
    'clientResources.gatewayPatterns.sdx-p2p-consumer.r1.upgrades.tokenExchange',
    options.requireManagedUpgrades
  );
  consumerPattern.upgrades = consumerUpgrades;

  const providerPattern = existingPattern(
    servicePatterns,
    'sdx-p2p-provider.r1',
    input.environment
  );
  setManagedSetting(
    providerPattern,
    'clientRuntimeOverride',
    security.clientRuntimeOverride,
    input.environment,
    'serviceResources.gatewayPatterns.sdx-p2p-provider.r1.clientRuntimeOverride'
  );
  const providerUpgrades = recordOrEmpty(
    providerPattern.upgrades,
    input.environment,
    'serviceResources.gatewayPatterns.sdx-p2p-provider.r1.upgrades'
  );
  if ('tokenExchange' in providerUpgrades) {
    throw managedSettingError(
      input.environment,
      'serviceResources.gatewayPatterns.sdx-p2p-provider.r1.upgrades.tokenExchange',
      'provider-edge token exchange is not allowed for managed SDX.R1.00 connections'
    );
  }
  setManagedProviderToken(
    providerUpgrades,
    'token',
    security.provider.token,
    providerAudience(input.service),
    input.environment,
    'serviceResources.gatewayPatterns.sdx-p2p-provider.r1.upgrades.token',
    options.requireManagedUpgrades
  );
  providerPattern.upgrades = providerUpgrades;

  return { clientResources, serviceResources };
}

/**
 * R1 no longer generates a provider audience. Preserve a non-empty audience
 * already stored on a connection so older consumer configurations continue to
 * work, while keeping every active token-exchange setting authoritative. The
 * scope allowlist is regenerated from the current catalog instead of trusting
 * the copy stored on the connection.
 */
function setManagedTokenExchange(
  target: Record<string, unknown>,
  key: string,
  canonical: Record<string, unknown>,
  environment: string | undefined,
  path: string,
  required = false
): void {
  if (!(key in target)) {
    if (required) {
      throw managedSettingError(
        environment,
        path,
        'is required for managed SDX.R1.00 connections'
      );
    }
    target[key] = canonical;
    return;
  }

  const existing = recordOrEmpty(target[key], environment, path);
  const { audience, ...managed } = existing;
  delete managed.scopes;
  const canonicalManaged = { ...canonical };
  delete canonicalManaged.scopes;
  // Upgrade only an otherwise identical legacy snapshot pointing to an approved
  // endpoint. The result always contains the full authoritative mapping, so this
  // compatibility path cannot restore legacy mode or accept a caller's mapping.
  const legacyMatches =
    Array.isArray(canonicalManaged.tokenEndpoints) &&
    (canonicalManaged.tokenEndpoints as TokenExchangeEndpoint[]).some(
      (entry) => {
        const legacy = { ...canonicalManaged };
        delete legacy.tokenEndpoints;
        legacy.tokenEndpoint = canonicalUrl(new URL(entry.token_endpoint));
        return isDeepStrictEqual(managed, legacy);
      }
    );
  if (!isDeepStrictEqual(managed, canonicalManaged) && !legacyMatches) {
    throw managedSettingError(
      environment,
      path,
      'conflicts with the authoritative R1 security configuration'
    );
  }
  if (audience !== undefined && !nonBlank(audience)) {
    throw managedSettingError(
      environment,
      `${path}.audience`,
      'must be a non-empty string when retained for backward compatibility'
    );
  }

  target[key] = audience === undefined ? canonical : { ...canonical, audience };
}

/** Upgrade the former provider-client audience to the SDX exchange client. */
function setManagedProviderToken(
  target: Record<string, unknown>,
  key: string,
  canonical: Record<string, unknown>,
  formerProviderAudience: string | undefined,
  environment: string | undefined,
  path: string,
  required = false
): void {
  if (!(key in target) && required) {
    throw managedSettingError(
      environment,
      path,
      'is required for managed SDX.R1.00 connections'
    );
  }
  if (key in target && !isDeepStrictEqual(target[key], canonical)) {
    const formerCanonical = {
      ...canonical,
      allowedAud: formerProviderAudience,
    };
    if (
      !formerProviderAudience ||
      !isDeepStrictEqual(target[key], formerCanonical)
    ) {
      throw managedSettingError(
        environment,
        path,
        'conflicts with the authoritative R1 security configuration'
      );
    }
  }
  target[key] = canonical;
}

export function managedApplicationScopesForEnvironment(
  catalog: ResourceScopeEntry[],
  environment: string
): string[] {
  return normalizeManagedApplicationScopes(
    environment,
    catalog
      .filter((entry) =>
        entry.services?.some((service) => service.environment === environment)
      )
      .map((entry) => entry.name)
  );
}

function normalizeManagedApplicationScopes(
  environment: string,
  scopes: string[] | undefined
): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw configurationError(environment, ['catalog.scopes']);
  }

  const normalized = scopes.map((scope) => nonBlank(scope));
  if (normalized.some((scope) => !scope || /\s/.test(scope))) {
    throw withDetails(
      new InternalError(
        `SDX.R1.00 scope catalog contains an invalid OAuth scope for the configured environment`
      ),
      { environment, field: 'catalog.scopes' }
    );
  }

  return Array.from(new Set(normalized as string[])).sort();
}

function providerAudience(service: ServiceCatalogEntry): string | undefined {
  return nonBlank(service.subsystem?.clientId);
}

function setManagedSetting(
  target: Record<string, unknown>,
  key: string,
  canonical: unknown,
  environment: string | undefined,
  path: string,
  required = false
): void {
  if (!(key in target) && required) {
    throw managedSettingError(
      environment,
      path,
      'is required for managed SDX.R1.00 connections'
    );
  }
  if (key in target && !isDeepStrictEqual(target[key], canonical)) {
    throw managedSettingError(
      environment,
      path,
      'conflicts with the authoritative R1 security configuration'
    );
  }
  target[key] = canonical;
}

function childRecord(
  parent: Record<string, unknown>,
  key: string,
  environment: string | undefined
): Record<string, unknown> {
  const value = parent[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw managedSettingError(
      environment,
      key,
      'must be an object for managed SDX.R1.00 connections'
    );
  }
  return value as Record<string, unknown>;
}

function existingPattern(
  patterns: Record<string, unknown>,
  key: string,
  environment: string | undefined
): Record<string, unknown> {
  const pattern = patterns[key];
  if (!pattern || typeof pattern !== 'object' || Array.isArray(pattern)) {
    throw managedSettingError(
      environment,
      `gatewayPatterns.${key}`,
      'is required for managed SDX.R1.00 connections'
    );
  }
  return pattern as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function recordOrEmpty(
  value: unknown,
  environment: string | undefined,
  path: string
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw managedSettingError(
      environment,
      path,
      'must be an object for managed SDX.R1.00 connections'
    );
  }
  return value as Record<string, unknown>;
}

function cloneRecord(value: unknown): Record<string, unknown> {
  const record = optionalRecord(value);
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function managedSettingError(
  environment: string | undefined,
  field: string,
  message: string
): Error {
  return withDetails(new BadRequestError(`${field} ${message}`), {
    environment,
    field,
  });
}

function configurationError(
  environment: string | undefined,
  missing: string[]
): Error {
  const name = environment || '(unspecified)';
  return withDetails(
    new InternalError(
      `SDX.R1.00 security configuration for environment '${name}' is missing: ${missing.join(
        ', '
      )}`
    ),
    { environment, missing }
  );
}

function requestError(
  message: string,
  environment: string,
  field: string
): Error {
  return withDetails(new BadRequestError(message), { environment, field });
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueCanonicalUrls(
  environment: string,
  field: string,
  values: string[]
): URL[] {
  const urls = values.map((value) => parseHttpUrl(environment, field, value));
  return Array.from(
    new Map(urls.map((url) => [canonicalUrl(url), url])).values()
  );
}

function parseHttpUrl(environment: string, field: string, value: string): URL {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error();
    }
    return url;
  } catch {
    throw withDetails(
      new InternalError(
        `SDX.R1.00 security configuration for environment '${environment}' has an invalid URL in ${field}`
      ),
      { environment, field }
    );
  }
}

function canonicalUrl(url: URL): string {
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}${url.search}${url.hash}`;
}

function isEndpointForIssuer(endpoint: URL, issuer: URL): boolean {
  if (endpoint.origin !== issuer.origin) return false;

  const endpointPath = endpoint.pathname.replace(/\/+$/, '');
  const issuerPath = issuer.pathname.replace(/\/+$/, '');
  return (
    endpointPath === issuerPath || endpointPath.startsWith(`${issuerPath}/`)
  );
}
