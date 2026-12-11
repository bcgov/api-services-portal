export interface GroupMembership {
  name?: string;
  parent?: string;
  members?: GroupMember[];
}
export interface GroupAccess {
  name?: string;
  parent?: string;
  roles: GroupRole[];
}

export interface GroupMember {
  member: UserReference;
  roles: string[];
}

export interface GroupRole {
  name: string;
  permissions: GroupPermission[];
}

export interface GroupPermission {
  resource?: string;
  scopes: string[];
}

export interface UserReference {
  id?: string;
  email?: string;
  name?: string; // can be passed along but not used for lookups; only for display purposes
}

export interface OrgNamespace {
  name: string;
  orgUnit: string;
  enabled: boolean;
  permDataPlane?: string;
  permDomains?: string[];
  permRuntimeGroup?: string;
  updatedAt: number;
}

export interface RuntimeGroupNamespace {
  name: string;
  org?: string;
  permDomains: string[];
}
