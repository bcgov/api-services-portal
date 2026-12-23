import fetch from 'node-fetch';
import { FieldErrors, ValidateError } from '@tsoa/runtime';
import { Logger } from '../../logger';

const logger = Logger('wf.OASValidation');

const DEFAULT_RULESET = 'basic-ruleset';
const DEFAULT_TIMEOUT_MS = 30000;

export interface OpenAPISpecValidationResult {
  valid: boolean;
  version: string;
  ruleset: string;
  durationMs?: number;
  validatedAt?: string;
  summary?: {
    errors: number;
    warnings: number;
    infos: number;
    hints: number;
  };
  results?: {
    code: string;
    message: string;
    severity: 'error' | 'warn' | 'info' | 'hint';
    path: string[];
  }[];
}

export class OpenAPISpecValidationError extends ValidateError {
  public result: OpenAPISpecValidationResult;

  constructor(result: OpenAPISpecValidationResult) {
    super(
      validationFields('spec', formatValidationFailure(result)),
      'Validation Failed'
    );
    this.name = 'OpenAPISpecValidationError';
    this.result = result;
  }
}

export class OpenAPISpecValidationServiceUnavailableError extends Error {
  public cause?: unknown;

  constructor(message = 'OAS validation service unavailable', cause?: unknown) {
    super(message);
    this.name = 'OpenAPISpecValidationServiceUnavailableError';
    this.cause = cause;
  }
}

export class OpenAPISpecValidationService {
  private validationApiUrl: string;
  private version?: string;
  private configuredRuleset?: string;
  private timeoutMs: number;

  constructor(
    validationApiUrl = process.env.OAS_VALIDATION_API_URL,
    version = process.env.OAS_VALIDATION_RULESET_VERSION,
    ruleset = process.env.OAS_VALIDATION_RULESET,
    timeoutMs = timeoutMsFromEnv(process.env.OAS_VALIDATION_API_TIMEOUT_MS)
  ) {
    if (!validationApiUrl) {
      throw new Error('OAS_VALIDATION_API_URL is required');
    }

    this.validationApiUrl = validationApiUrl.replace(/\/+$/, '');
    this.version = version;
    this.configuredRuleset = ruleset;
    this.timeoutMs = timeoutMs;
  }

  public async validateRuleset(
    spec: string,
    requestedVersion?: string
  ): Promise<OpenAPISpecValidationResult> {
    const result = await this.createValidation(spec, requestedVersion);

    if (!result.valid) {
      throw new OpenAPISpecValidationError(result);
    }

    return result;
  }

  private async createValidation(
    spec: string,
    requestedVersion?: string
  ): Promise<OpenAPISpecValidationResult> {
    const { version, defaultVersion } = await this.resolveVersion(
      requestedVersion
    );
    const ruleset = await this.getRuleset(
      version,
      defaultVersion,
      requestedVersion !== undefined
    );
    const url = `${this.validationApiUrl}/versions/${encodeURIComponent(
      version
    )}/rulesets/${encodeURIComponent(ruleset)}/validations`;

    logger.debug(
      'Validating OpenAPI spec using version %s and ruleset %s',
      version,
      ruleset
    );

    const res = await fetchWithTimeout(url, this.timeoutMs, {
      method: 'POST',
      body: spec,
      headers: {
        'Content-Type': contentTypeForSpec(spec),
      },
    });

    if (!res.ok) {
      const body = await res.text();
      logger.error(
        'OpenAPI spec validation request failed for version %s and ruleset %s - %d %s: %s',
        version,
        ruleset,
        res.status,
        res.statusText,
        body
      );
      throw new OpenAPISpecValidationServiceUnavailableError(
        `OAS validation service unavailable: ${res.status} ${res.statusText}`
      );
    }

    return (await res.json()) as OpenAPISpecValidationResult;
  }

  /**
   * `version` is the one to validate against; `defaultVersion` is the one this
   * environment uses when an OAD does not declare x-csbc-api-standard.
   */
  private async resolveVersion(
    requestedVersion?: string
  ): Promise<{ version: string; defaultVersion: string }> {
    const supportedVersions = await this.getSupportedVersions();
    const latestVersion = supportedVersions[0];
    if (!latestVersion) {
      throw new OpenAPISpecValidationServiceUnavailableError(
        'OpenAPI specification validation service did not return any ruleset versions'
      );
    }

    if (this.version && !supportedVersions.includes(this.version)) {
      logger.error(
        "Configured OAS_VALIDATION_RULESET_VERSION '%s' is not supported. Falling back to latest supported version '%s'.",
        this.version,
        latestVersion
      );
      this.version = undefined;
    }

    const targetVersion = this.version || latestVersion;

    if (requestedVersion) {
      if (!supportedVersions.includes(requestedVersion)) {
        throw new ValidateError(
          validationFields(
            'info.x-csbc-api-standard',
            `OpenAPI specification declares unsupported x-csbc-api-standard '${requestedVersion}'. Update info.x-csbc-api-standard to '${targetVersion}'.`
          ),
          'Validation Failed'
        );
      }
      return { version: requestedVersion, defaultVersion: targetVersion };
    }

    this.version = targetVersion;
    return { version: targetVersion, defaultVersion: targetVersion };
  }

  /**
   * Returns the ruleset to validate with. When the version does not include the
   * configured ruleset, validation fails instead of using a weaker ruleset, both
   * for a version the OAD declares and for the environment's default version.
   */
  private async getRuleset(
    version: string,
    defaultVersion: string,
    isRequestedVersion: boolean
  ): Promise<string> {
    const ruleset = this.configuredRuleset;
    if (!ruleset) {
      return DEFAULT_RULESET;
    }

    if (await this.hasRuleset(version, ruleset)) {
      return ruleset;
    }

    const defaultHasRuleset =
      version !== defaultVersion &&
      (await this.hasRuleset(defaultVersion, ruleset));

    if (!defaultHasRuleset) {
      logger.error(
        "Configured OAS_VALIDATION_RULESET '%s' is not available for the default version '%s'. Check OAS_VALIDATION_RULESET and OAS_VALIDATION_RULESET_VERSION.",
        ruleset,
        defaultVersion
      );
    }

    const problem = isRequestedVersion
      ? `OpenAPI specification declares x-csbc-api-standard '${version}', which does not include the ruleset '${ruleset}' required by this environment.`
      : `OpenAPI specification does not declare x-csbc-api-standard, and this environment's default version '${version}' does not include the required ruleset '${ruleset}'.`;
    const resolution = defaultHasRuleset
      ? `Update info.x-csbc-api-standard to '${defaultVersion}'.`
      : `Declare a version that includes '${ruleset}', or contact the environment's operator.`;

    throw new ValidateError(
      validationFields('info.x-csbc-api-standard', `${problem} ${resolution}`),
      'Validation Failed'
    );
  }

  private async hasRuleset(version: string, ruleset: string): Promise<boolean> {
    return (await this.getSupportedRulesets(version)).includes(ruleset);
  }

  private async getSupportedVersions(): Promise<string[]> {
    const res = await fetchWithTimeout(
      `${this.validationApiUrl}/versions`,
      this.timeoutMs,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    if (!res.ok) {
      const body = await res.text();
      logger.error(
        'OpenAPI spec validation versions request failed - %d %s: %s',
        res.status,
        res.statusText,
        body
      );
      throw new OpenAPISpecValidationServiceUnavailableError(
        `OAS validation service unavailable: ${res.status} ${res.statusText}`
      );
    }

    const body = (await res.json()) as { versions?: string[] };
    return body.versions || [];
  }

  private async getSupportedRulesets(version: string): Promise<string[]> {
    const res = await fetchWithTimeout(
      `${this.validationApiUrl}/versions/${encodeURIComponent(version)}/rulesets`,
      this.timeoutMs,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    if (!res.ok) {
      const body = await res.text();
      logger.error(
        'OpenAPI spec validation rulesets request failed for version %s - %d %s: %s',
        version,
        res.status,
        res.statusText,
        body
      );
      throw new OpenAPISpecValidationServiceUnavailableError(
        `OAS validation service unavailable: ${res.status} ${res.statusText}`
      );
    }

    const body = (await res.json()) as { rulesets?: string[] };
    return body.rulesets || [];
  }
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  options: any
): Promise<any> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err) {
    if ((err as any)?.name === 'AbortError') {
      logger.error(
        'OpenAPI spec validation request timed out after %dms: %s',
        timeoutMs,
        url
      );
      throw new OpenAPISpecValidationServiceUnavailableError(
        'OAS validation service unavailable: request timed out',
        err
      );
    }
    logger.error('OpenAPI spec validation request failed: %s', err);
    throw new OpenAPISpecValidationServiceUnavailableError(
      'OAS validation service unavailable',
      err
    );
  } finally {
    clearTimeout(timeout);
  }
}

function timeoutMsFromEnv(value?: string): number {
  const timeoutMs = Number(value);
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
}

function contentTypeForSpec(
  spec: string
): 'application/json' | 'application/yaml' {
  try {
    JSON.parse(spec);
    return 'application/json';
  } catch {
    return 'application/yaml';
  }
}

function validationFields(field: string, message: string): FieldErrors {
  return {
    [field]: {
      message,
    },
  };
}

function formatValidationFailure(result: OpenAPISpecValidationResult): string {
  const errors = result.results?.filter((r) => r.severity === 'error') || [];
  const details = errors
    .slice(0, 3)
    .map((error) => {
      const path = error.path?.length ? ` at ${error.path.join('.')}` : '';
      return `${error.code}${path}: ${error.message}`;
    })
    .join('; ');

  const errorCount = result.summary?.errors ?? errors.length;
  return [
    `OpenAPI specification failed validation with ruleset '${result.ruleset}' and ${errorCount} error(s).`,
    details,
  ]
    .filter(Boolean)
    .join(' ');
}
