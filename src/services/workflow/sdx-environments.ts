import { ValidateError } from '@tsoa/runtime';

/**
 * Portal setting that lists the SDX environment labels an OAS service may be
 * uploaded to. Comma-separated, for example `apsdev` or `stg,bct,bc`.
 */
export const SDX_ENVIRONMENTS_ENV_VAR = 'SDX_ENVIRONMENTS';

/**
 * An environment label is used verbatim in service names
 * (`ENV.CLASS.ID.SERVICE.v1`) and runtime-group hosts, so it is kept to a
 * single lowercase alphanumeric token.
 */
const ENVIRONMENT_LABEL_PATTERN = /^[a-z0-9]+$/;

/**
 * Parses the comma-separated `SDX_ENVIRONMENTS` value into a list of labels.
 * Throws a configuration `Error` when the value is missing, empty, or contains
 * a label that is not a lowercase alphanumeric token.
 */
export function parseSdxEnvironments(rawValue: string | undefined): string[] {
  if (rawValue === undefined || rawValue.trim().length === 0) {
    throw new Error(`${SDX_ENVIRONMENTS_ENV_VAR} is required`);
  }

  const environments = rawValue
    .split(',')
    .map((label) => label.trim())
    .filter((label) => label.length > 0);

  if (environments.length === 0) {
    throw new Error(
      `${SDX_ENVIRONMENTS_ENV_VAR} must list at least one environment`
    );
  }

  const invalidLabels = environments.filter(
    (label) => !ENVIRONMENT_LABEL_PATTERN.test(label)
  );
  if (invalidLabels.length > 0) {
    throw new Error(
      `${SDX_ENVIRONMENTS_ENV_VAR} contains invalid environment label(s) ${invalidLabels
        .map((label) => `'${label}'`)
        .join(', ')}; labels must be lowercase alphanumeric`
    );
  }

  return Array.from(new Set(environments));
}

/**
 * Returns the configured list of valid SDX environment labels.
 */
export function getSdxEnvironments(): string[] {
  return parseSdxEnvironments(process.env[SDX_ENVIRONMENTS_ENV_VAR]);
}

/**
 * Startup check so a misconfigured Portal fails fast rather than rejecting
 * every service upload at request time.
 */
export function validateSdxEnvironmentsConfig(): void {
  getSdxEnvironments();
  getSdxRuntimeHostDomains();
}

/**
 * Rejects an OAS service upload whose `environment` is not one of the
 * configured SDX environments. Matching is exact (labels are lowercase).
 */
export function assertSdxEnvironment(environment: string): void {
  const validEnvironments = getSdxEnvironments();
  if (validEnvironments.includes(environment)) {
    return;
  }
  throw new ValidateError(
    {
      environment: {
        message: `Environment '${environment}' is not a valid SDX environment. Valid environments: ${validEnvironments.join(
          ', '
        )}`,
        value: environment,
      },
    },
    'Validation Failed'
  );
}

/** Optional per-environment DNS domains for instances sharing a cluster. */
export function getSdxRuntimeHostDomains(): Record<string, string> {
  const raw = process.env.SDX_RUNTIME_HOST_DOMAINS;
  if (!raw) return {};
  let domains: unknown;
  try {
    domains = JSON.parse(raw);
  } catch {
    throw new Error('SDX_RUNTIME_HOST_DOMAINS must be a JSON object');
  }
  const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  if (
    !domains ||
    typeof domains !== 'object' ||
    Array.isArray(domains) ||
    Object.entries(domains).some(
      ([environment, domain]) =>
        !ENVIRONMENT_LABEL_PATTERN.test(environment) ||
        typeof domain !== 'string' ||
        domain.length > 200 ||
        !domainPattern.test(domain) ||
        domain.split('.').some((label) => label.length > 63)
    )
  ) {
    throw new Error(
      'SDX_RUNTIME_HOST_DOMAINS must map environment labels to DNS domains'
    );
  }
  return domains as Record<string, string>;
}

export function getSdxRuntimeHost(name: string, environment: string): string {
  const domains = getSdxRuntimeHostDomains();
  const domain = Object.prototype.hasOwnProperty.call(domains, environment)
    ? domains[environment]
    : 'servers.sdx';
  return `${name}.${environment}.${domain}`;
}
