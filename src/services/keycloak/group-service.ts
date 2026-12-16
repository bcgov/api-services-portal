import { strict as assert } from 'assert';
import { Logger } from '../../logger';
import KeycloakAdminClient from '@keycloak/keycloak-admin-client';
import GroupRepresentation from '@keycloak/keycloak-admin-client/lib/defs/groupRepresentation';
import UserRepresentation from '@keycloak/keycloak-admin-client/lib/defs/userRepresentation';

const logger = Logger('kc.group');

// KC26 requires explicit pagination - default limit is 10, so we set a high max
const MAX_GROUPS_RESULTS = 1000;

export class KeycloakGroupService {
  private allGroups: any = undefined;
  private subGroupsFullCache: Map<string, Promise<GroupRepresentation[]>> =
    new Map();
  private kcAdminClient: KeycloakAdminClient;

  constructor(issuerUrl: string) {
    const baseUrl = issuerUrl.substr(0, issuerUrl.indexOf('/realms'));
    const realmName = issuerUrl.substr(issuerUrl.lastIndexOf('/') + 1);
    logger.debug('%s %s', baseUrl, realmName);
    this.kcAdminClient = new KeycloakAdminClient({ baseUrl, realmName });
  }

  public async cacheGroups() {
    this.allGroups = await this.getAllGroups();
  }

  public async login(
    clientId: string,
    clientSecret: string
  ): Promise<KeycloakGroupService> {
    logger.debug('[login] %s', clientId);

    await this.kcAdminClient
      .auth({
        grantType: 'client_credentials',
        clientId: clientId,
        clientSecret: clientSecret,
      })
      .catch((err: any) => {
        logger.error('[login] Login failed %s', err);
        throw err;
      });
    return this;
  }

  public getAdminClient(): KeycloakAdminClient {
    return this.kcAdminClient;
  }

  // public async createIfMissingHierarchy(
  //   groupName: string,
  //   parentGroupNames: string[]
  // ) {
  //   let parentGroup = null;
  //   for (const parentGroupName of groupNames) {
  //     const groups = (await this.kcAdminClient.groups.find()).filter(
  //       (group: GroupRepresentation) => group.name == parentGroupName
  //     );

  //     parentGroup = groups[0];
  //   }
  // }

  public async createGroup(name: string) {
    logger.debug('[createGroup] %s', name);
    await this.kcAdminClient.groups.create({ name });
  }

  public async updateGroup(group: GroupRepresentation): Promise<void> {
    logger.debug('[updateGroup] %j', group);
    await this.kcAdminClient.groups.update({ id: group.id }, group);
  }

  public async createIfMissing(
    parentGroupName: string,
    groupName: string
  ): Promise<{ created: boolean; id: string }> {
    const group = (
      await this.kcAdminClient.groups.find({
        first: 0,
        max: MAX_GROUPS_RESULTS,
      })
    ).find((group: GroupRepresentation) => group.name == parentGroupName);
    return await this.createIfMissingForParentGroup(group, groupName);
  }

  public async createRootGroup(groupName: string) {
    logger.debug('[createRootGroup] %s', groupName);

    const result = await this.kcAdminClient.groups.create({
      name: groupName,
    } as GroupRepresentation);
    logger.debug('[createRootGroup] Result %j', result);
    return result;
  }

  public async createIfMissingForParentGroup(
    parentGroup: GroupRepresentation,
    groupName: string
  ): Promise<{ created: boolean; id: string }> {
    const subGroups = await this.subGroups(parentGroup, groupName);

    const match = subGroups.filter(
      (group: GroupRepresentation) => group.name == groupName
    );
    if (match.length == 0) {
      logger.debug('[createIfMissing] CREATE %s...', groupName);
      const newGroup = await this.kcAdminClient.groups.createChildGroup(
        { id: parentGroup.id },
        {
          name: groupName,
        }
      );
      logger.info('[createIfMissing] CREATED %s %j', groupName, newGroup);
      return { created: true, id: newGroup.id };
    } else {
      logger.debug('[createIfMissing] EXISTS %s', groupName);
      return { created: false, id: match[0].id };
    }
  }

  public async getAllGroups() {
    return this.kcAdminClient.groups.find({
      first: 0,
      max: MAX_GROUPS_RESULTS,
    });
  }

  public async search(
    search: string,
    briefRepresentation: boolean = true
  ): Promise<GroupRepresentation[]> {
    const result = await this.kcAdminClient.groups.find({
      search,
      first: 0,
      max: MAX_GROUPS_RESULTS,
      briefRepresentation,
    });
    logger.debug('[search] %j', result);
    return result;
  }

  public async findByName(
    root: string,
    name: string,
    briefRepresentation: boolean = true
  ) {
    return await this.getGroup(root, name);
  }

  public async getGroups(
    parentGroupName: string,
    briefRepresentation: boolean = true
  ) {
    return (
      await this.kcAdminClient.groups.find({
        briefRepresentation,
        first: 0,
        max: MAX_GROUPS_RESULTS,
      })
    ).filter((group: GroupRepresentation) => group.name == parentGroupName);
  }

  public async getGroupById(id: string) {
    logger.debug('[getGroupById] %s', id);
    return this.kcAdminClient.groups.findOne({ id });
  }

  public async hasGroup(parentGroupName: string, groupName: string) {
    const listOfGroups = this.allGroups
      ? this.allGroups
      : await this.kcAdminClient.groups.find({
          first: 0,
          max: MAX_GROUPS_RESULTS,
        });
    const groups = listOfGroups.filter(
      (group: GroupRepresentation) => group.name == parentGroupName
    );
    const groupSubGroups = await this.subGroups(groups.pop(), groupName);

    if (
      groupSubGroups.filter(
        (group: GroupRepresentation) => group.name == groupName
      ).length == 0
    ) {
      return false;
    } else {
      return true;
    }
  }

  public async setSubGroups(
    group: GroupRepresentation
  ): Promise<GroupRepresentation[]> {
    if (group.subGroups.length == 0 && group.subGroupCount > 0) {
      const subGroups = await this.kcAdminClient.groups.listSubGroups({
        parentId: group.id,
        first: 0,
        max: MAX_GROUPS_RESULTS,
      });
      group.subGroups = subGroups;
    }
    return group.subGroups;
  }
  /**
   * Returns every direct child group, paging until Keycloak reports no more
   * results. This is used by write paths that must not silently skip groups.
   */
  public async listAllSubGroups(
    group: GroupRepresentation
  ): Promise<GroupRepresentation[]> {
    const subGroups: GroupRepresentation[] = [];
    let first = 0;

    while (true) {
      const page = await this.kcAdminClient.groups.listSubGroups({
        parentId: group.id,
        briefRepresentation: false,
        first,
        max: MAX_GROUPS_RESULTS,
      });
      subGroups.push(...page);

      if (page.length === 0) {
        return subGroups;
      }
      first += page.length;
    }
  }

  private async subGroups(
    group: GroupRepresentation,
    childGroupName: string
  ): Promise<GroupRepresentation[]> {
    return this.kcAdminClient.groups.listSubGroups({
      parentId: group.id,
      search: childGroupName,
      first: 0,
      max: MAX_GROUPS_RESULTS,
      briefRepresentation: false,
    });
  }

  public getSubGroupsFull(
    parentGroup: GroupRepresentation
  ): Promise<GroupRepresentation[]> {
    const key = parentGroup.id;
    if (!this.subGroupsFullCache.has(key)) {
      this.subGroupsFullCache.set(
        key,
        this.kcAdminClient.groups
          .listSubGroups({
            parentId: parentGroup.id,
            first: 0,
            max: MAX_GROUPS_RESULTS,
            briefRepresentation: false,
          })
          .catch((err: any) => {
            this.subGroupsFullCache.delete(key);
            throw err;
          })
      );
    }
    return this.subGroupsFullCache.get(key);
  }

  public async getGroup(parentGroupName: string, groupName: string) {
    const listOfGroups = this.allGroups
      ? this.allGroups
      : await this.kcAdminClient.groups.find({
          first: 0,
          max: MAX_GROUPS_RESULTS,
        });
    const groups = listOfGroups.filter(
      (group: GroupRepresentation) => group.name == parentGroupName
    );
    logger.debug('Groups = %j', groups);
    const parentGroup = groups[0];
    if (!parentGroup) {
      logger.error('[getGroup] Parent group MISSING %s', parentGroupName);
      return null;
    }
    const subGroups = await this.subGroups(parentGroup, groupName);

    logger.debug('SubGroups = %j', subGroups.length);
    const grp = subGroups.find(
      (group: GroupRepresentation) => group.name == groupName
    );
    if (!grp) {
      logger.error('[getGroup] MISSING %s', groupName);
      return null;
    }
    logger.debug('[getGroup] FOUND   %s', groupName);
    logger.debug('[getGroup] FOUND   %j', grp);
    return grp;
  }

  /**
   * Looks up a single group by its full path (for example
   * `/access-manager/systems/<clientId>`) in one request, regardless of how many
   * groups the realm has. Returns null when the group does not exist.
   */
  public async findGroupByPath(
    path: string
  ): Promise<GroupRepresentation | null> {
    try {
      return await this.kcAdminClient.realms.getGroupByPath({
        realm: this.kcAdminClient.realmName,
        path: path.replace(/^\//, ''),
      });
    } catch (err: any) {
      if (err?.response?.status === 404) {
        return null;
      }
      throw err;
    }
  }

  public async listMembers(id: string): Promise<UserRepresentation[]> {
    return this.kcAdminClient.groups.listMembers({ id });
  }

  public async addMemberToGroup(id: string, groupId: string): Promise<string> {
    logger.debug('[addMemberToGroup] %s from %s', id, groupId);
    return this.kcAdminClient.users.addToGroup({ id, groupId });
  }

  public async delMemberFromGroup(
    id: string,
    groupId: string
  ): Promise<string> {
    logger.debug('[delMemberFromGroup] %s from %s', id, groupId);
    return this.kcAdminClient.users.delFromGroup({ id, groupId });
  }

  public async lookupMemberByEmail(email: string): Promise<string> {
    const foundUsers = await this.kcAdminClient.users.find({
      email,
      exact: true,
    });
    if (foundUsers.length == 0) {
      logger.warn('[lookupMemberByEmail] User not found %s', email);
    }
    return foundUsers.length == 0 ? null : foundUsers[0].id;
  }

  public async deleteGroup(id: string): Promise<void> {
    logger.debug('[deleteGroup] %s', id);
    await this.kcAdminClient.groups.del({ id });
  }
}
