import type { FastifyBaseLogger } from 'fastify';
import {
  ConnectionRequestInput,
  SdxMemberApiClient,
  ServiceCatalogEntry,
} from '../clients/sdx-member/index.js';
import { SDXP2PConsumerPattern } from './gateway-patterns/sdx-p2p-consumer.js';
import { SDXP2PConsumerAccessPattern } from './gateway-patterns/sdx-p2p-consumer-access.js';
import { SDXP2PProviderPattern } from './gateway-patterns/sdx-p2p-provider.js';
import { SDXRuntimeGroupPattern } from './gateway-patterns/sdx-runtime-group.js';
import { SDXKeysPattern } from './gateway-patterns/sdx-keys.js';
import type { KeySetChanges } from './gateway-patterns/sdx-keys.js';
import { SDXServicePattern } from './gateway-patterns/sdx-service.js';
import { SDXServiceOpsPattern } from './gateway-patterns/sdx-service-ops.js';
import { raiseValidateError } from './gateway-patterns/utils.js';
import { BadRequestError, withDetails } from '../errors/api-errors.js';
import { PolicyService } from './policy-service.js';

import { loadEnvironments } from '../config/environments.js';
import { SDXSubsystemPattern } from './gateway-patterns/sdx-subsystem.js';
import { IntegrationAccessService } from './integration-access-service.js';
import type { GatewayAdminService } from './gateway-admin-service.js';
import { managedApplicationScopesForEnvironment } from './policies/SDX.R1.00/security-config.js';

export interface PatternOutput {
  documents: any[];
  _delete_handling?: 'delete' | 'apply';
  _gateway_id?: string;
  _changes?: KeySetChanges;
}

/**
 * A gateway pattern turns a small set of parameters into a list of gateway
 * resource documents. The optional `inject` step fetches the SDX Member data
 * the pattern needs (subsystems, services, connections, runtime groups, …)
 * through the typed {@link SdxMemberApiClient}.
 */
export interface PatternProcessor {
  id: () => string;
  requiredParams: () => string[];
  eval: (inputs: any, data?: any) => any[];
  inject?: (inputs: any, ctx?: { action?: string }) => Promise<any>;
  deleteHandling: (data?: any) => 'delete' | 'apply';
}

export interface GatewayPatternConfig {
  patternName: string;
  parameters: Record<string, any>;
  action?: 'preview' | 'apply' | 'diff' | 'delete';
}

/**
 * Evaluates gateway patterns against the SDX Member API. Construct one per
 * request from the authenticated `sdx` OAuth client.
 */
export class PatternsEvaluatorService {
  private readonly patterns: Record<string, PatternProcessor>;

  constructor(
    private readonly policyService: PolicyService,
    private readonly sdx: SdxMemberApiClient,
    integrationAccessService: IntegrationAccessService,
    gatewayAdmin?: GatewayAdminService,
    private readonly logger?: FastifyBaseLogger
  ) {
    this.patterns = {
      [SDXKeysPattern.ID]: new SDXKeysPattern(sdx, gatewayAdmin, logger),
      [SDXP2PConsumerAccessPattern.ID]: new SDXP2PConsumerAccessPattern(
        sdx,
        integrationAccessService,
        logger
      ),
      [SDXP2PConsumerPattern.ID]: new SDXP2PConsumerPattern(
        sdx,
        logger,
        gatewayAdmin
      ),
      [SDXP2PProviderPattern.ID]: new SDXP2PProviderPattern(
        sdx,
        logger,
        gatewayAdmin
      ),
      [SDXRuntimeGroupPattern.ID]: new SDXRuntimeGroupPattern(sdx, logger),
      [SDXServicePattern.ID]: new SDXServicePattern(sdx, logger, gatewayAdmin),
      [SDXServiceOpsPattern.ID]: new SDXServiceOpsPattern(
        sdx,
        logger,
        gatewayAdmin
      ),
      [SDXSubsystemPattern.ID]: new SDXSubsystemPattern(sdx, logger),
    };
  }

  /**
   * Takes a ConnectionRequestChange event and gets the integrationId
   * and builds an IntegrationAccessRequest that will be forwarded
   * to CSS for provisioning
   */
  async buildResourcesUsingConnectionRequest(
    id: string,
    action: 'preview' | 'apply' | 'diff' | 'delete',
    service: ServiceCatalogEntry,
    connection: ConnectionRequestInput
  ): Promise<PatternOutput[]> {
    if (connection.environment !== service.environment) {
      throw new BadRequestError(
        `Connection request environment '${connection.environment}' does not match service environment '${service.environment}'`
      );
    }

    let effectiveConnection = connection;

    // Evaluate submitted resources for preview, apply and diff
    // actions, not for delete
    if (action !== 'delete') {
      effectiveConnection = await this.validateConnectionRequest(
        action,
        service,
        connection
      );
    }

    // use the gateway patterns to create the resources
    const gatewayPatterns = {
      ...(effectiveConnection.clientResources?.gatewayPatterns as any),
      ...(effectiveConnection.serviceResources?.gatewayPatterns as any),
    };

    this.logger?.debug(
      'Evaluating patterns: %s',
      Object.keys(gatewayPatterns).join(', ')
    );

    const results = [];
    for (const patternName of Object.keys(gatewayPatterns)) {
      this.logger?.debug(
        'Building resources using pattern %s with parameters %j',
        patternName,
        gatewayPatterns[patternName]
      );
      const patternResult = await this.buildResourcesUsingPattern({
        patternName: patternName,
        parameters: {
          ...{
            connId: id,
            clientId: effectiveConnection.clientId,
            serviceId: effectiveConnection.serviceId,
          },
          ...gatewayPatterns[patternName],
        },
        action,
      });
      results.push(patternResult);
    }

    return results;
  }

  async validateConnectionRequest(
    action: 'preview' | 'apply' | 'diff',
    service: ServiceCatalogEntry,
    connection: ConnectionRequestInput
  ): Promise<ConnectionRequestInput> {
    if (connection.environment !== service.environment) {
      throw new BadRequestError(
        `Connection request environment '${connection.environment}' does not match service environment '${service.environment}'`
      );
    }

    const environmentConfig = loadEnvironments()[connection.environment];
    const managedApplicationScopes =
      connection.policyVersion === 'SDX.R1.00'
        ? managedApplicationScopesForEnvironment(
            await this.sdx.listCatalogScopes(),
            connection.environment
          )
        : undefined;
    const preflightContext = {
      environment: connection.environment,
      environmentConfig,
      service,
      requesterDetails: connection.requesterDetails,
      managedApplicationScopes,
    };
    this.policyService.preflightConnectionRequest(
      connection.policyVersion || '',
      preflightContext
    );
    const enforcedResources = this.policyService.enforceConnectionResources(
      connection.policyVersion || '',
      preflightContext,
      {
        clientResources: connection.clientResources,
        serviceResources: connection.serviceResources,
      }
    );
    const effectiveConnection = {
      ...connection,
      ...enforcedResources,
    } as ConnectionRequestInput;

    // Defaults are generated for new requests. Update enforcement rejects
    // missing or conflicting required upgrades while preserving authoritative
    // scope refreshes and legacy audience normalization before Cedar runs.
    const combinedScopes = [
      ...(effectiveConnection.requesterDetails?.scopes || []),
    ];
    if (effectiveConnection.requesterDetails?.service?.privacyZone) {
      combinedScopes.push(
        effectiveConnection.requesterDetails.service.privacyZone
      );
    }

    const {
      provisionerStatus: _provisionerStatus,
      proposedConfiguration: _proposedConfiguration,
      lifecycleIntent: _lifecycleIntent,
      ...policyConnection
    } = effectiveConnection;
    const policyContext = {
      ...policyConnection,
      combinedScopes,
      action,
      globals: {
        environment: environmentConfig,
        // R0's schema does not declare this field. Cedar rejects the whole
        // request when it is present, so only R1 receives it.
        ...(managedApplicationScopes ? { managedApplicationScopes } : {}),
      },
    };

    this.logger?.debug('Evaluating policy with %j', policyContext);
    const policyResult = this.policyService.validateConnectionRequest(
      effectiveConnection.policyVersion || '',
      policyContext
    );
    if (!policyResult.allowed) {
      this.logger?.error('Policy check failed: %j', policyResult);
      throw withDetails(
        new BadRequestError(
          `Connection request change not allowed by '${effectiveConnection.policyVersion}' policy`
        ),
        { reason: policyResult }
      );
    }
    this.logger?.debug('Policy check passed: %j', policyResult);
    return effectiveConnection;
  }

  /**
   *
   * @param inputs
   * @returns PatternOutput
   */
  async buildResourcesUsingPattern({
    patternName,
    parameters,
    action,
  }: GatewayPatternConfig): Promise<PatternOutput> {
    const pattern = this.patterns[patternName];
    if (!pattern) {
      raiseValidateError('Invalid input', 'pattern', 'unsupported pattern');
    }

    this.expectRequiredParams(parameters, pattern.requiredParams());

    if (pattern.inject) {
      const data = await pattern.inject(parameters, { action });
      this.logger?.info('Pattern inject data for %s: %j', patternName, data);
      return {
        _gateway_id: data.gatewayId,
        _delete_handling: pattern.deleteHandling(data),
        documents: pattern.eval(parameters, data),
        _changes: data.changes,
      };
    }

    return { documents: pattern.eval(parameters) };
  }

  private expectRequiredParams(
    provided: Record<string, any>,
    required: string[]
  ): void {
    const missing = required.filter((param) => !provided[param]);
    if (missing.length > 0) {
      raiseValidateError(
        'Invalid input',
        missing.join(', '),
        'missing required parameter'
      );
    }
  }
}
