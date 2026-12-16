import {
  getOrganizationMemberDetails,
  MemberOrganization,
} from '../keystone/organization';
import { GroupMember } from '../org-groups/types';
import { OpenApiSpec, Subsystem } from '../keystone/types';
import assert from 'assert';

export interface CatalogOrganizationDetail {
  name: string;
  title: string;
  description?: string;
  publicBodyId?: string;
  member: MemberOrganization;
  access?: GroupMember[];
  subsystems?: {
    name: string;
    description?: string;
    clientId: string;
    serviceCount: number;
  }[];
}

export async function getCatalogOrganization(
  ctx: any,
  name: string,
  includeSubsystems: boolean
): Promise<CatalogOrganizationDetail> {
  const { data, errors } = await ctx.executeGraphQL({
    query: `query CatalogOrganization($name: String!, $cards: Boolean!) {
      allOrganizations(where: { name: $name }, first: 1) {
        name title description publicBodyId tags
      }
      allSubsystems(where: { organization: { name: $name } }) @include(if: $cards) {
        name description
      }
      allOpenAPISpecs(where: { subsystem: { organization: { name: $name } } }) @include(if: $cards) {
        subsystem { name }
      }
    }`,
    variables: { name, cards: includeSubsystems },
  });
  if (errors?.length) throw errors[0];
  const org = data.allOrganizations[0];
  const member = org && getOrganizationMemberDetails(org.tags);
  assert.ok(member, 'Organization not found');
  const { title, description, publicBodyId } = org;
  const result = { name, title, description, publicBodyId, member };
  if (!includeSubsystems) return result;

  const counts = new Map<string, number>();
  for (const { subsystem } of data.allOpenAPISpecs) {
    counts.set(subsystem.name, (counts.get(subsystem.name) ?? 0) + 1);
  }
  return {
    ...result,
    subsystems: data.allSubsystems.map(
      (sub: Pick<Subsystem, 'name' | 'description'>) => ({
        name: sub.name,
        description: sub.description,
        clientId: `${member.memberClass}.${member.memberId}.${sub.name}`,
        serviceCount: counts.get(sub.name) ?? 0,
      })
    ),
  };
}

export interface CatalogServiceDetail {
  name: string;
  title: string;
  version: string;
  specVersion?: string;
  summary?: string;
  description?: string;
  operations: {
    operationId?: string;
    method: string;
    path: string;
    summary?: string;
    tags?: string[];
    scopes: { name: string; description?: string }[];
  }[];
}

export async function getCatalogServices(
  ctx: any,
  organization: string,
  name: string
): Promise<CatalogServiceDetail[]> {
  const { data, errors } = await ctx.executeGraphQL({
    query: `query CatalogServices($organization: String!, $name: String!) {
      allOpenAPISpecs(where: { subsystem: { organization: { name: $organization }, name: $name } }) {
        name title version specVersion summary description operations
      }
    }`,
    variables: { organization, name },
  });
  if (errors?.length) throw errors[0];
  return data.allOpenAPISpecs.map((service: OpenApiSpec) => ({
    ...service,
    operations: JSON.parse(service.operations || '[]').map(
      (operation: CatalogServiceDetail['operations'][number]) => ({
        ...operation,
        scopes: operation.scopes ?? [],
      })
    ),
  }));
}
