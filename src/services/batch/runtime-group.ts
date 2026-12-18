import { Keystone } from '@keystonejs/keystone';
import {
  deleteRecordByInternalId,
  getRecords,
  removeEmpty,
  removeKeys,
  replaceKey,
  syncRecordsThrowErrors,
  transformAllRefID,
} from '../../batch/feed-worker';
import { strict as assert } from 'assert';
import { RuntimeGroup } from './types';
import { RuntimeGroup as KeystoneRuntimeGroup } from '../keystone/types';
import { BatchResult } from '../../batch/types';
import { regExprValidation } from '../utils';
import { Logger } from '../../logger';
import { ProvisionerService } from '../provisioner';
import { assertIsDefined } from '../../controllers/ioc/assert';
import { NamespaceService } from '../org-groups';
import { RuntimeGroupNamespace } from '../org-groups/types';
import { getGwaProductEnvironment } from '../workflow/get-namespaces';
import { ConflictError } from '../conflict-error';
import { getSdxRuntimeHost } from '../workflow/sdx-environments';

const logger = Logger('batch.runtime-group');

type RuntimeGroupNamespaceService = Pick<
  NamespaceService,
  'listNamespacesByRuntimeGroup' | 'setPermittedDomains'
>;

type RuntimeGroupProvisioner = Pick<ProvisionerService, 'getGatewayResources'>;

interface RuntimeGroupServiceDependencies {
  namespaceServiceFactory?: (
    context: Keystone
  ) => Promise<RuntimeGroupNamespaceService>;
  provisioner?: RuntimeGroupProvisioner;
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, '');
}

function endpointHostname(endpoint: string): string {
  return normalizeDomain(new URL(endpoint).hostname);
}

function reconcileDomains(
  domains: string[],
  oldHostname: string,
  newHostname: string,
  keepOldHostname: boolean
): string[] {
  const reconciled = [...domains];
  if (!reconciled.some((domain) => normalizeDomain(domain) === newHostname)) {
    reconciled.push(newHostname);
  }

  return keepOldHostname
    ? reconciled
    : reconciled.filter((domain) => normalizeDomain(domain) !== oldHostname);
}

class RuntimeGroupService {
  constructor(private dependencies: RuntimeGroupServiceDependencies = {}) {}

  validateRuntimeGroup = (name: string): void => {
    regExprValidation(
      '^[a-z0-9]{3,8}$',
      name,
      'Runtime Group name must be between 3 and 8 lowercase alpha-numeric characters'
    );
  };

  upsertRuntimeGroup = async (
    context: Keystone,
    body: RuntimeGroup,
    existing?: KeystoneRuntimeGroup
  ): Promise<BatchResult> => {
    const input = { ...body };

    // Configuration affects new registrations only; existing hosts require an
    // explicit migration and must not change during an unrelated update.
    input['host'] =
      existing?.host || getSdxRuntimeHost(input.name, input.environment);
    if (!input.sdxEndpoint) {
      input.sdxEndpoint = `https://${input['host']}`;
    }
    if (!input.consumerEndpoint) {
      input.consumerEndpoint = `http://internal.${input['host']}`;
    }

    if (
      existing?.consumerEndpoint &&
      endpointHostname(existing.consumerEndpoint) !==
        endpointHostname(input.consumerEndpoint)
    ) {
      await this.synchronizeConsumerEndpoint(context, existing, input);
    }

    // The database update is intentionally last. If a namespace update or
    // the database write fails, the old endpoint remains in the database and
    // the whole idempotent reconciliation can be retried safely.
    return await syncRecordsThrowErrors(
      context,
      'RuntimeGroup',
      undefined,
      input
    );
  };

  private createNamespaceService = async (
    context: Keystone
  ): Promise<RuntimeGroupNamespaceService> => {
    if (this.dependencies.namespaceServiceFactory) {
      return this.dependencies.namespaceServiceFactory(context);
    }

    const envCtx = await getGwaProductEnvironment(context, false);
    const service = new NamespaceService(envCtx.issuerEnvConfig.issuerUrl);
    await service.login(
      envCtx.issuerEnvConfig.clientId,
      envCtx.issuerEnvConfig.clientSecret
    );
    return service;
  };

  private getProvisioner = (): RuntimeGroupProvisioner =>
    this.dependencies.provisioner ||
    new ProvisionerService(process.env.PROVISIONER_URL!);

  private synchronizeConsumerEndpoint = async (
    context: Keystone,
    existing: KeystoneRuntimeGroup,
    input: RuntimeGroup
  ): Promise<void> => {
    const oldHostname = endpointHostname(existing.consumerEndpoint);
    const newHostname = endpointHostname(input.consumerEndpoint);
    const namespaceService = await this.createNamespaceService(context);
    const runtimeGroups = await this.findRuntimeGroupsByName(
      context,
      existing.name
    );
    const hostedOrganizations = new Set(
      existing.hostedOrganizations.map((organization) => organization.name)
    );
    const namespaces = (
      await namespaceService.listNamespacesByRuntimeGroup(existing.name)
    ).filter(
      (namespace) =>
        (namespace.name === existing.namespace ||
          (namespace.org && hostedOrganizations.has(namespace.org))) &&
        namespace.permDomains.some(
          (domain) => normalizeDomain(domain) === oldHostname
        )
    );

    await this.assertGatewaysHaveNoRoutes(namespaces, existing.environment);

    for (const namespace of namespaces) {
      const keepOldHostname = this.isHostnameStillRequired(
        runtimeGroups,
        existing,
        input,
        namespace,
        oldHostname
      );
      const domains = reconcileDomains(
        namespace.permDomains,
        oldHostname,
        newHostname,
        keepOldHostname
      );
      const changed = await namespaceService.setPermittedDomains(
        namespace.name,
        domains
      );
      logger.debug(
        '[synchronizeConsumerEndpoint] namespace=%s changed=%s old=%s new=%s',
        namespace.name,
        changed,
        oldHostname,
        newHostname
      );
    }
  };

  private assertGatewaysHaveNoRoutes = async (
    namespaces: RuntimeGroupNamespace[],
    environment: string
  ): Promise<void> => {
    const provisioner = this.getProvisioner();
    const resources = await Promise.all(
      namespaces.map((namespace) =>
        provisioner.getGatewayResources(namespace.name, environment)
      )
    );
    const gatewaysWithRoutes = namespaces
      .filter((_namespace, index) =>
        resources[index].some(
          (resource: any) => resource.entity_name?.toLowerCase() === 'routes'
        )
      )
      .map((namespace) => namespace.name);

    if (gatewaysWithRoutes.length > 0) {
      throw new ConflictError(
        `Runtime group consumerEndpoint cannot be changed because gateway namespace${
          gatewaysWithRoutes.length === 1 ? '' : 's'
        } ${gatewaysWithRoutes.join(', ')} ${
          gatewaysWithRoutes.length === 1 ? 'contains' : 'contain'
        } routes. Active endpoint migration is not supported by this operation.`
      );
    }
  };

  private isHostnameStillRequired = (
    runtimeGroups: KeystoneRuntimeGroup[],
    existing: KeystoneRuntimeGroup,
    input: RuntimeGroup,
    namespace: RuntimeGroupNamespace,
    oldHostname: string
  ): boolean => {
    const reservedDomains = (
      process.env.SDX_RESERVED_DOMAINS
        ? process.env.SDX_RESERVED_DOMAINS.split(',')
        : ['pzgw.api.gov.bc.ca']
    ).map(normalizeDomain);

    if (reservedDomains.includes(oldHostname)) {
      return true;
    }

    return runtimeGroups.some((runtimeGroup) => {
      // Every environment publishes its pattern routes to the shared runtime-
      // group gateway; subsystem gateways remain scoped to their organization.
      const usesNamespace =
        namespace.name === existing.namespace ||
        (namespace.org &&
          runtimeGroup.hostedOrganizations.some(
            (organization) => organization.name === namespace.org
          ));
      if (!usesNamespace) {
        return false;
      }

      const isUpdatedRecord =
        runtimeGroup.id === existing.id ||
        (runtimeGroup.name === existing.name &&
          runtimeGroup.environment === existing.environment);
      const consumerEndpoint = isUpdatedRecord
        ? input.consumerEndpoint
        : runtimeGroup.consumerEndpoint;
      const host = isUpdatedRecord ? input.host : runtimeGroup.host;

      return (
        (consumerEndpoint &&
          endpointHostname(consumerEndpoint) === oldHostname) ||
        (host && normalizeDomain(host) === oldHostname)
      );
    });
  };

  listRuntimeGroupsByOrganization = async (
    context: Keystone,
    org: string
  ): Promise<RuntimeGroup[]> => {
    const batchClause = {
      query: '$org: String',
      clause: '{ organization: { name: $org } }',
      variables: { org },
    };
    const records: RuntimeGroup[] = await getRecords(
      context,
      'RuntimeGroup',
      'allRuntimeGroups',
      [],
      batchClause
    );

    return records
      .map((o) => removeEmpty(o))
      .map((o) => transformAllRefID(o, ['organization']))
      .map((o) => replaceKey(o, 'namespace', 'gatewayId'))
      .map((o) => removeKeys(o, ['id']));
  };

  listHostedRuntimeGroupsForOrganization = async (
    context: Keystone,
    org: string
  ): Promise<RuntimeGroup[]> => {
    const batchClause = {
      query: '$org: String',
      clause: '{ hostedOrganizations_some: { name: $org } }',
      variables: { org },
    };
    const records: RuntimeGroup[] = await getRecords(
      context,
      'RuntimeGroup',
      'allRuntimeGroups',
      [],
      batchClause
    );

    return records
      .map((o) => removeEmpty(o))
      .map((o) => transformAllRefID(o, ['organization']))
      .map((o) => replaceKey(o, 'namespace', 'gatewayId'))
      .map((o) =>
        removeKeys(o, [
          'id',
          'hostedOrganizations',
          'sdxEndpoint',
          'consumerEndpoint',
          'gatewayId',
        ])
      );
  };

  deleteRuntimeGroup = async (
    context: Keystone,
    org: string,
    name: string,
    environment: string,
    force: boolean = false
  ): Promise<BatchResult> => {
    const rgList = await new RuntimeGroupService().findOrgRuntimeGroupsByName(
      context,
      org,
      name
    );
    const entry = rgList.find((rg) => rg.environment === environment);
    assertIsDefined(
      entry,
      'environment',
      'Runtime Group not found for the specified environment'
    );

    const result = await deleteRecordByInternalId(
      context,
      'RuntimeGroup',
      entry.id
    );
    return result;
  };

  checkRuntimeGroup = async (
    context: Keystone,
    org: string,
    name: string,
    environment: string
  ): Promise<KeystoneRuntimeGroup> => {
    const runtimeGroups = await this.findRuntimeGroupsByName(context, name);

    if (runtimeGroups.length === 0) {
      return null;
    }

    assert.strictEqual(
      runtimeGroups.every((rg) => rg.organization?.name === org),
      true,
      'Runtime Group not owned by organization'
    );

    return runtimeGroups.find((rg) => rg.environment === environment) || null;
  };

  findHostedRuntimeGroupsByName = async (
    context: Keystone,
    org: string,
    name: string
  ): Promise<KeystoneRuntimeGroup[]> => {
    const runtimeGroups = await getRecords(
      context,
      'RuntimeGroup',
      undefined,
      ['organization', 'hostedOrganizations'],
      {
        query: '$name: String!',
        clause: '{ name: $name }',
        variables: { name },
      }
    );

    assert.strictEqual(
      runtimeGroups.length > 0,
      true,
      'Runtime group does not exist'
    );

    return runtimeGroups.filter((rg) =>
      rg.hostedOrganizations.some((o: any) => o.name === org)
    );
  };

  findOrgRuntimeGroupsByName = async (
    context: Keystone,
    org: string,
    name: string
  ): Promise<KeystoneRuntimeGroup[]> => {
    const groups = await this.findRuntimeGroupsByName(context, name);
    return groups.filter((rg) => rg.organization?.name === org);
  };

  findRuntimeGroupsByName = async (
    context: Keystone,
    name: string
  ): Promise<KeystoneRuntimeGroup[]> => {
    const runtimeGroups = await getRecords(
      context,
      'RuntimeGroup',
      undefined,
      ['organization', 'hostedOrganizations'],
      {
        query: '$name: String!',
        clause: '{ name: $name }',
        variables: { name },
      }
    );

    return runtimeGroups;
  };

  findRuntimeGroupByUniqueName = async (
    context: Keystone,
    name: string,
    quiet: boolean = false
  ): Promise<KeystoneRuntimeGroup> => {
    const records = await getRecords(
      context,
      'RuntimeGroup',
      undefined,
      ['organization', 'hostedOrganizations'],
      {
        query: '$name: String!',
        clause: '{ name: $name }',
        variables: { name },
      }
    );

    assert.strictEqual(
      !quiet && records.length == 0,
      false,
      'Runtime Group not found'
    );

    return records.length == 0 ? null : records.pop();
  };

  checkRuntimeGroupByUniqueName = async (
    context: Keystone,
    name: string,
    org: string
  ): Promise<KeystoneRuntimeGroup> => {
    const records = await getRecords(
      context,
      'RuntimeGroup',
      undefined,
      ['organization', 'hostedOrganizations'],
      {
        query: '$name: String!',
        clause: '{ name: $name }',
        variables: { name },
      }
    );

    assert.strictEqual(records.length == 0, false, 'Runtime Group not found');
    return records.pop();
  };

  findRuntimeGroupByUniqueHost = async (
    context: Keystone,
    host: string
  ): Promise<KeystoneRuntimeGroup> => {
    const records = await getRecords(
      context,
      'RuntimeGroup',
      undefined,
      ['organization', 'hostedOrganizations'],
      {
        query: '$host: String!',
        clause: '{ host: $host }',
        variables: { host },
      }
    );

    assert.strictEqual(
      records.length == 0,
      false,
      `Runtime Group with host '${host}' not found`
    );
    return records.pop();
  };

  generateCertSignRequestToken = async (
    org: string,
    runtimeGroup: KeystoneRuntimeGroup
  ): Promise<string> => {
    let validSdxEndpoint = true;
    try {
      new URL(runtimeGroup.sdxEndpoint);
    } catch {
      validSdxEndpoint = false;
    }
    assert.strictEqual(
      validSdxEndpoint,
      true,
      'A valid SDX Endpoint URL is required for requesting a token'
    );

    // The provisioner resolves the target step-ca instance from the runtime
    // group's environment, rather than the portal calling a single, global
    // step-ca directly. It also derives the certificate subject and SANs
    // from the runtime group named in the path, so they don't need to be
    // passed here.
    const provisioner = new ProvisionerService(process.env.PROVISIONER_URL!);

    logger.debug(
      "Requesting token for runtime group '%s' (environment '%s')",
      runtimeGroup.name,
      runtimeGroup.environment
    );

    const { token } = await provisioner.postCertToken(
      org,
      runtimeGroup.name,
      runtimeGroup.environment
    );
    return token;
  };
}

export { RuntimeGroupService };
