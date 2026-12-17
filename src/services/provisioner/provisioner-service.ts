import fetch from 'node-fetch';
import { ConnectionRequest } from '../keystone/types';
import { Logger } from '../../logger';
import {
  IssuerMisconfigError,
  issuerMisconfigFromHttpError,
} from '../issuerMisconfigError';

const logger = Logger('services.provisioner');
const DEFAULT_VALIDATION_TIMEOUT_MS = 10000;

type CSRRequest = {
  requester_name: string;
  requester_email: string;
};

type CertTokenResponse = {
  token: string;
};

type ConnectionRequestChangeEventResponse = {
  applied: number;
  failed: number;
  results: any[];
  preview?: any[];
};

export type PostPatternsResponse = {
  applied: number;
  failed: number;
  results: any[];
  preview?: any[];
  changes?: {
    operation: string;
    added: Array<{ kid: string; name: string }>;
    removed: Array<{ kid: string; name: string }>;
    retained: Array<{ kid: string; name: string }>;
  };
};

export class ProvisionerService {
  private provisionerUrl: string;
  private validationTimeoutMs: number;

  constructor(
    provisionerUrl: string,
    validationTimeoutMs = timeoutMsFromEnv(
      process.env.PROVISIONER_VALIDATION_TIMEOUT_MS
    )
  ) {
    this.provisionerUrl = provisionerUrl;
    this.validationTimeoutMs = validationTimeoutMs;
  }

  public async validateConnectionRequest(
    connection: ConnectionRequest
  ): Promise<{ valid: true }> {
    const payload = this.connectionRequestPayload(connection);
    logger.debug('Calling %s', `${this.provisionerUrl}/connections/validate`);

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.validationTimeoutMs
    );
    try {
      return await fetch(`${this.provisionerUrl}/connections/validate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal as any,
      })
        .then(checkStatus)
        .then((r) => r.json())
        .then((r) => r as { valid: true });
    } catch (err) {
      if ((err as any)?.name === 'AbortError') {
        logger.error(
          'Provisioner connection validation timed out after %dms',
          this.validationTimeoutMs
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  private connectionRequestPayload(connection: ConnectionRequest) {
    const parseResource = (value: unknown) =>
      typeof value === 'string' ? JSON.parse(value) : value;
    const provisionerStatus = parseResource(connection.provisionerStatus) || {};
    const lifecycleIntent = parseResource(connection.lifecycleIntent) || {};
    return {
      clientId: connection.clientId,
      serviceId: connection.serviceId,
      policyVersion: connection.policyVersion,
      environment: connection.environment,
      isApproved: connection.isApproved,
      requesterDetails: parseResource(connection.requesterDetails),
      clientResources: parseResource(connection.clientResources),
      serviceResources: parseResource(connection.serviceResources),
      operationId: provisionerStatus.operationId,
      lifecycleAction: lifecycleIntent.action,
    };
  }

  public async postPatterns(
    pattern: string,
    parameters: { [key: string]: any },
    action: 'preview' | 'apply' | 'diff' | 'delete'
  ): Promise<PostPatternsResponse> {
    const payload = {
      parameters,
    };

    logger.debug('Calling %s', `${this.provisionerUrl}/patterns/${pattern}`);

    const res = await fetch(
      `${this.provisionerUrl}/patterns/${pattern}?action=${action}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      }
    )
      .then(checkStatus)
      .then((r) => r.json())
      .then((r) => r as PostPatternsResponse);

    return res;
  }

  public async postCSR(
    org: string,
    runtimeGroup: string,
    environment: string,
    csrRequest: CSRRequest
  ): Promise<any> {
    logger.debug(
      'Calling %s',
      `${this.provisionerUrl}/organizations/${org}/runtime-groups/${runtimeGroup}/environments/${environment}/csr`
    );

    const res = await fetch(
      `${this.provisionerUrl}/organizations/${org}/runtime-groups/${runtimeGroup}/environments/${environment}/csr`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(csrRequest),
      }
    )
      .then(checkStatus)
      .then((r) => r.json());

    return res;
  }

  public async postCertToken(
    org: string,
    runtimeGroup: string,
    environment: string
  ): Promise<CertTokenResponse> {
    logger.debug(
      'Calling %s',
      `${this.provisionerUrl}/organizations/${org}/runtime-groups/${runtimeGroup}/environments/${environment}/cert-token`
    );

    const res = await fetch(
      `${this.provisionerUrl}/organizations/${org}/runtime-groups/${runtimeGroup}/environments/${environment}/cert-token`,
      {
        method: 'POST',
      }
    )
      .then(checkStatus)
      .then((r) => r.json());

    return res;
  }

  public async postConnectionRequestChangeEvent(
    connection: ConnectionRequest,
    action: 'apply' | 'delete',
    waitForCompletion = false,
    onFailure?: (error: unknown) => Promise<void> | void
  ): Promise<void> {
    // credentials will be using the gwa admin
    let body: string | undefined;
    const request = (async () => {
      try {
        const payload = this.connectionRequestPayload(connection);

        logger.debug(
          'Calling %s',
          `${this.provisionerUrl}/connections/${connection.id}?action=${action}`
        );

        body = JSON.stringify(payload);
        const response = await fetch(
          `${this.provisionerUrl}/connections/${connection.id}?action=${action}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body,
          }
        )
          .then(checkStatus)
          .then((r) => r.json())
          .then((r) => r as ConnectionRequestChangeEventResponse);

        logger.debug(
          'Provisioner response: applied=%d, failed=%d : %j',
          response.applied,
          response.failed,
          response
        );
      } catch (err) {
        logger.error(
          'Provisioner Sent: %s',
          body || 'Payload preparation failed before dispatch.'
        );
        logger.error('Provisioner Error: %s', err);
        if (onFailure) {
          try {
            await onFailure(err);
          } catch (statusError) {
            logger.error(
              'Unable to record provisioner dispatch failure: %s',
              statusError
            );
          }
        }
      }
    })();

    // Revoke is one orchestrated action: wait until the provisioner has
    // persisted its terminal callback before verifying cleanup and deleting
    // the connection record. Other lifecycle events keep their established
    // asynchronous response behavior.
    if (waitForCompletion) {
      await request;
    }
  }

  public async deleteGateway(
    gatewayId: string
  ): Promise<{ gatewayId: string; result: string }> {
    const url = `${this.provisionerUrl}/gateways/${encodeURIComponent(
      gatewayId
    )}`;
    logger.debug('Calling DELETE %s', url);

    // No Content-Type: the provisioner rejects a JSON content type without a body
    return await fetch(url, { method: 'DELETE' })
      .then(checkStatus)
      .then((r) => r.json());
  }

  public async getGatewayResources(
    gatewayId: string,
    environment?: string,
    tag?: string
  ): Promise<any> {
    const params = {
      ...(environment ? { environment } : {}),
      ...(tag ? { tag } : {}),
    };

    logger.debug(
      'Calling %s',
      `${
        this.provisionerUrl
      }/gateways/${gatewayId}/resources?${new URLSearchParams(params)}`
    );

    const res = await fetch(
      `${
        this.provisionerUrl
      }/gateways/${gatewayId}/resources?${new URLSearchParams(params)}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    )
      .then(checkStatus)
      .then((r) => r.json());

    return res;
  }
}

function timeoutMsFromEnv(value?: string): number {
  const timeoutMs = Number(value);
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_VALIDATION_TIMEOUT_MS;
}

async function checkStatus(res: any) {
  if (res.ok) {
    return res;
  } else {
    logger.error('Error - %d %s', res.status, res.statusText);
    const body = await res.text();
    logger.error('ERROR ' + body);
    throw new IssuerMisconfigError(
      issuerMisconfigFromHttpError(res.status, res.statusText, body)
    );
  }
}
