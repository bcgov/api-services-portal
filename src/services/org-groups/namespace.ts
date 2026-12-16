import { strict as assert } from 'assert';
import { Logger } from '../../logger';
import { KeycloakGroupService } from '../keycloak';
import { OrgNamespace, RuntimeGroupNamespace } from './types';

const logger = Logger('org-group.ns');

export class NamespaceService {
  private groupService;

  constructor(issuerUrl: string, groupService?: KeycloakGroupService) {
    this.groupService = groupService || new KeycloakGroupService(issuerUrl);
  }

  async login(clientId: string, clientSecret: string) {
    await this.groupService.login(clientId, clientSecret);
  }

  async markNotification(ns: string, viewed: boolean): Promise<void> {
    const group = await this.groupService.getGroup('ns', ns);

    group.attributes['org-notice-viewed'] = [`${viewed}`];

    logger.debug('[markNotification] %s - %s', ns, viewed);

    await this.groupService.updateGroup(group);
  }

  /*
    Update the Group attributes for org and org-unit
  */
  async assignNamespaceToOrganization(
    ns: string,
    org: string,
    orgUnit: string,
    orgEnabled: boolean
  ): Promise<boolean> {
    const group = await this.groupService.getGroup('ns', ns);

    logger.debug('[assignNamespaceToOrganization] %s - Group = %j', ns, group);

    assert.strictEqual(group === null, false, 'Namespace not found');

    assert.strictEqual(
      'org' in group.attributes && org != group.attributes['org'],
      false,
      `[${ns}] Org Already assigned`
    );
    assert.strictEqual(
      'org-unit' in group.attributes && orgUnit != group.attributes['org-unit'],
      false,
      `[${ns}] Org Unit Already assigned`
    );

    if (
      'org' in group.attributes &&
      group.attributes['org'][0] === org &&
      'org-unit' in group.attributes &&
      group.attributes['org-unit'][0] === orgUnit &&
      'org-enabled' in group.attributes &&
      group.attributes['org-enabled'][0] === `${orgEnabled}`
    ) {
      logger.info(
        '[assignNamespaceToOrganization] %s - Already assigned and %s',
        ns,
        orgEnabled ? 'enabled' : 'disabled'
      );
      return false;
    }

    group.attributes['org'] = [org];
    group.attributes['org-unit'] = [orgUnit];
    group.attributes['org-enabled'] = [orgEnabled];
    if (!('org-updated-at' in group.attributes)) {
      // only update the first time that org and org unit are set
      group.attributes['org-updated-at'] = [new Date().getTime()];
    }
    if (
      orgEnabled &&
      (!('org-enabled' in group.attributes) ||
        group.attributes['org-enabled'][0] != `${orgEnabled}`)
    ) {
      group.attributes['org-notice-viewed'] = ['false'];
    }
    await this.groupService.updateGroup(group);
    return true;
  }

  async unassignNamespaceFromOrganization(
    ns: string,
    org: string,
    orgUnit: string
  ): Promise<boolean> {
    const group = await this.groupService.getGroup('ns', ns);

    logger.debug(
      '[unassignNamespaceFromOrganization] %s - Group = %j',
      ns,
      group
    );

    if (
      'org' in group.attributes &&
      group.attributes['org'][0] === org &&
      'org-unit' in group.attributes &&
      group.attributes['org-unit'][0] === orgUnit
    ) {
      logger.debug(
        '[unassignNamespaceFromOrganization] %s - Matched assignment - removing',
        ns
      );
      delete group.attributes['org'];
      delete group.attributes['org-unit'];
      delete group.attributes['org-enabled'];
      delete group.attributes['org-notice-viewed'];
      delete group.attributes['org-updated-at'];
      await this.groupService.updateGroup(group);
      return true;
    } else {
      logger.warn(
        '[unassignNamespaceFromOrganization] %s - No matching assignment found for %s/%s',
        ns,
        org,
        orgUnit
      );
    }
    return false;
  }

  async markNamespaceAsDecommissioned(ns: string): Promise<boolean> {
    const group = await this.groupService.getGroup('ns', ns);

    logger.debug('[markNamespaceAsDecommissioned] %s - Group = %j', ns, group);

    assert.strictEqual(group === null, false, 'Namespace not found');

    // A retried namespace delete can reach here after an earlier attempt
    // already marked the group
    if (group.attributes['decommissioned']?.[0] === 'true') {
      logger.debug('[markNamespaceAsDecommissioned] %s - Already marked', ns);
      return true;
    }

    group.attributes['decommissioned'] = ['true'];
    await this.groupService.updateGroup(group);
    return true;
  }

  async checkNamespaceAvailable(ns: string): Promise<void> {
    const groupExists: boolean = await this.groupService.hasGroup('ns', ns);
    assert.strictEqual(groupExists, false, 'Namespace already exists');
  }

  async listAssignedNamespacesByOrg(org: string): Promise<OrgNamespace[]> {
    const groups = await this.groupService.getGroups('ns', false);
    assert.strictEqual(
      groups.length == 1 && groups[0].name == 'ns',
      true,
      'Unexpected data returned'
    );

    const namespaceGroups = await this.groupService.setSubGroups(groups[0]);

    const matches = namespaceGroups
      .filter(
        (group) =>
          'org' in group.attributes && group.attributes['org'][0] === org
      )
      .map(
        (group) =>
          ({
            name: group.name,
            orgUnit:
              'org-unit' in group.attributes
                ? group.attributes['org-unit'][0]
                : undefined,
            enabled:
              'org-enabled' in group.attributes
                ? group.attributes['org-enabled'][0] === 'true'
                : false,
            permDomains:
              'perm-domains' in group.attributes
                ? group.attributes['perm-domains']
                : [],
            updatedAt:
              'org-updated-at' in group.attributes
                ? Number(group.attributes['org-updated-at'].pop())
                : 0,
          } as OrgNamespace)
      );
    logger.debug('[listAssignedNamespaces] [%s] Result %j', org, matches);
    return matches;
  }

  /**
   * Lists every gateway namespace whose permitted domains were derived from
   * the named runtime group.
   */
  async listNamespacesByRuntimeGroup(
    runtimeGroupName: string
  ): Promise<RuntimeGroupNamespace[]> {
    const groups = await this.groupService.getGroups('ns', false);
    assert.strictEqual(
      groups.length == 1 && groups[0].name == 'ns',
      true,
      'Unexpected namespace group data returned'
    );

    const namespaces = await this.groupService.listAllSubGroups(groups[0]);
    return namespaces
      .filter(
        (group) =>
          group.attributes?.['perm-runtime-group']?.[0] === runtimeGroupName &&
          group.attributes?.['decommissioned']?.[0] !== 'true'
      )
      .map((group) => ({
        name: group.name,
        org: group.attributes?.['org']?.[0],
        permDomains: [...(group.attributes?.['perm-domains'] || [])],
      }));
  }

  /**
   * Replaces only the permitted-domain attribute, preserving every other
   * namespace attribute. Returns false when the requested list is already
   * present so retries do not produce unnecessary Keycloak writes.
   */
  async setPermittedDomains(
    namespace: string,
    domains: string[]
  ): Promise<boolean> {
    const group = await this.groupService.getGroup('ns', namespace);
    assert.strictEqual(group === null, false, 'Namespace not found');

    const current = group.attributes?.['perm-domains'] || [];
    if (
      current.length === domains.length &&
      current.every(
        (domain: string, index: number) => domain === domains[index]
      )
    ) {
      return false;
    }

    group.attributes = group.attributes || {};
    group.attributes['perm-domains'] = domains;
    await this.groupService.updateGroup(group);
    return true;
  }

  async getNamespaceAttributes(
    ns: string
  ): Promise<{ [key: string]: string[] } | undefined> {
    const nsGroup = await this.groupService.findByName('ns', ns, false);
    return nsGroup ? nsGroup.attributes ?? {} : undefined;
  }

  async getNamespaceOrganizationDetails(ns: string): Promise<OrgNamespace> {
    const nsGroup = await this.groupService.findByName('ns', ns, false);

    if (nsGroup && 'org' in nsGroup.attributes) {
      return {
        name: nsGroup.attributes['org'].pop(),
        orgUnit:
          'org-unit' in nsGroup.attributes
            ? nsGroup.attributes['org-unit'].pop()
            : undefined,
        permDataPlane:
          'perm-data-plane' in nsGroup.attributes
            ? nsGroup.attributes['perm-data-plane'][0]
            : '',
        permDomains:
          'perm-domains' in nsGroup.attributes
            ? nsGroup.attributes['perm-domains']
            : [],
        permRuntimeGroup:
          'perm-runtime-group' in nsGroup.attributes
            ? nsGroup.attributes['perm-runtime-group'][0]
            : undefined,
        enabled:
          'org-enabled' in nsGroup.attributes
            ? nsGroup.attributes['org-enabled'][0] === 'true'
            : false,
        updatedAt:
          'org-updated-at' in nsGroup.attributes
            ? Number(nsGroup.attributes['org-updated-at'].pop())
            : 0,
      };
    } else {
      return undefined;
    }
  }
}
