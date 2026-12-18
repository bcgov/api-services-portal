import { InternalError, withDetails } from '../errors/api-errors.js';

export type TokenExchangeEndpoint = {
  issuer: string;
  token_endpoint: string;
};

/** Validate opt-in P2P mappings without changing the legacy configuration contract. */
export function validateTokenExchangeEndpoints(
  value: unknown,
  trustedIssuers: unknown,
  legacyEndpoint: unknown,
  environment: string
): TokenExchangeEndpoint[] | undefined {
  if (value === undefined) return undefined;
  const invalid = (reason: string): never => {
    throw withDetails(
      new InternalError(
        `P2P token exchange configuration for environment '${environment}': ${reason}`
      ),
      { environment, field: 'sdx_token_exchange_endpoints' }
    );
  };
  if (legacyEndpoint !== undefined) {
    invalid(
      'sdx_token_exchange_endpoints and sdx_token_exchange_token_url are mutually exclusive'
    );
  }
  const parse = (value: unknown, issuer = false): URL => {
    if (
      typeof value !== 'string' ||
      !/^https?:\/\//.test(value) ||
      /[\s\u0000-\u001f\u007f\\]/.test(value)
    ) {
      return invalid(
        'issuer and endpoint URLs must be nonblank strings without whitespace'
      );
    }
    const authority = value.match(/^https?:\/\/([^/?#]+)/)?.[1];
    if (
      !authority ||
      authority.includes('@') ||
      value.includes('#') ||
      (issuer && value.includes('?'))
    ) {
      return invalid(
        'issuer and endpoint URLs must have an authority and no credentials or fragments'
      );
    }
    try {
      const url = new URL(value);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.hash ||
        (issuer && url.search)
      ) {
        throw new Error();
      }
      return url;
    } catch {
      return invalid(
        'invalid issuer or endpoint URL (HTTP(S), no credentials or fragments required)'
      );
    }
  };
  const identity = (url: URL) =>
    `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  if (!Array.isArray(trustedIssuers) || trustedIssuers.length === 0) {
    invalid('sdx_trusted_issuers must contain the supported issuers');
  }
  const trusted = trustedIssuers as unknown[];
  const trustedKeys = trusted.map((issuer) => identity(parse(issuer, true)));
  if (new Set(trustedKeys).size !== trusted.length) {
    invalid('duplicate trusted issuer');
  }
  if (!Array.isArray(value) || value.length === 0) {
    invalid('sdx_token_exchange_endpoints must be a nonempty array');
  }
  const seen = new Set<string>();
  const entries = (value as unknown[]).map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return invalid('each mapping must contain an issuer and token_endpoint');
    }
    const record = entry as Record<string, unknown>;
    if (
      Object.keys(record).some(
        (key) => !['issuer', 'token_endpoint'].includes(key)
      )
    ) {
      invalid('unexpected field in issuer mapping');
    }
    const issuerUrl = parse(record.issuer, true);
    const endpointUrl = parse(record.token_endpoint);
    const key = identity(issuerUrl);
    if (seen.has(key)) invalid('duplicate mapped issuer');
    seen.add(key);
    // Keep the configured issuer verbatim: JWT issuer matching is exact.
    if (!trusted.includes(record.issuer))
      invalid('mapped issuer must exactly match a trusted issuer');
    const issuerPath = issuerUrl.pathname.replace(/\/+$/, '');
    if (
      endpointUrl.origin !== issuerUrl.origin ||
      !endpointUrl.pathname.startsWith(`${issuerPath}/`)
    ) {
      invalid('contradictory mapping: token endpoint is outside its issuer');
    }
    return {
      issuer: record.issuer as string,
      token_endpoint: record.token_endpoint as string,
    };
  });
  if (entries.length !== trusted.length)
    invalid('every trusted issuer requires exactly one mapping');
  return entries.sort((a, b) => a.issuer.localeCompare(b.issuer));
}
