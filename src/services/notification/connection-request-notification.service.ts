import { Logger } from '../../logger';
import { ConfigService } from '../config.service';
import {
  lookupProductEnvironmentServicesBySlug,
  lookupUsersByNamespace,
} from '../keystone';
import { OpenAPISpecService } from '../batch/oas-service';
import { SubsystemService } from '../batch/subsystem';
import { GetSubsystemEntryForSubsystem } from '../gateway-patterns/catalog';
import { OrgGroupService } from '../org-groups/org-group-service';
import { getEnvironmentContext } from '../workflow/get-namespaces';
import { firstName } from './name';
import { NotificationService } from './notification.service';
import { catalogueUrl, withoutTrailingSlash } from './urls';

const logger = Logger('connection-request-notification.service');

type ConnectionRequest = {
  clientId: string;
  serviceId: string;
  environment: string;
  policyVersion: string;
  requesterDetails?: string | Record<string, any>;
  isApproved?: boolean;
  isActive?: boolean;
  proposedConfiguration?: string | Record<string, any>;
  lifecycleIntent?: string | Record<string, any>;
  clientResources?: string | Record<string, any>;
  serviceResources?: string | Record<string, any>;
};

export type ConnectionNotificationEvent =
  | 'created'
  | 'reapproval'
  | 'approved'
  | 'rejected'
  | 'changesRejected'
  | 'revoked';

export const getConnectionNotificationEvent = (
  operation: string,
  existingItem: ConnectionRequest | undefined,
  updatedItem: ConnectionRequest | undefined,
  originalInput: Partial<ConnectionRequest> = {}
): ConnectionNotificationEvent | undefined => {
  if (operation === 'create') {
    return 'created';
  }

  if (operation === 'delete') {
    return existingItem?.isApproved ? 'revoked' : 'rejected';
  }

  if (operation !== 'update' || !existingItem || !updatedItem) {
    return undefined;
  }

  const previousProposal = parseJsonObject(existingItem.proposedConfiguration);
  const currentProposal = parseJsonObject(updatedItem.proposedConfiguration);
  const hadProposal = Object.keys(previousProposal).length > 0;
  const hasProposal = Object.keys(currentProposal).length > 0;

  if (!hadProposal && hasProposal) {
    return 'reapproval';
  }

  if (hadProposal && !hasProposal) {
    const promoted = [
      'policyVersion',
      'environment',
      'requesterDetails',
      'clientResources',
      'serviceResources',
    ].some((field) => Object.prototype.hasOwnProperty.call(originalInput, field));
    return promoted ? 'approved' : 'changesRejected';
  }

  if (!existingItem.isApproved && updatedItem.isApproved) {
    return 'approved';
  }

  return undefined;
};

const parseJsonObject = (value: unknown): Record<string, any> => {
  if (value && typeof value === 'object') return value as Record<string, any>;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const parseRequesterDetails = (
  requesterDetails: ConnectionRequest['requesterDetails']
) => {
  try {
    const details =
      typeof requesterDetails === 'string'
        ? JSON.parse(requesterDetails)
        : requesterDetails;
    return details;
  } catch {
    return undefined;
  }
};

type Requester = { name?: string; email?: string; username?: string };

// R0 stores the requester as `{ name, email }`. R1 may store it as a plain
// string (a name, or an email) with the email in `requesterEmail`.
const resolveRequester = (details: any): Requester | undefined => {
  const raw = details?.requester;
  const requesterEmail = details?.requesterEmail;
  if (typeof raw === 'string') {
    return {
      name: raw,
      email: requesterEmail || (raw.includes('@') ? raw : undefined),
    };
  }
  if (raw && typeof raw === 'object') {
    return { ...raw, email: raw.email || requesterEmail };
  }
  return requesterEmail ? { email: requesterEmail } : undefined;
};

const describeRequester = (requester?: Requester) => {
  const { name, email } = requester || {};
  if (name && email && name !== email) {
    return `${name} (${email})`;
  }
  return name || email || 'Not specified';
};

const subsystemClientId = (subsystem: any) => {
  if (!subsystem) {
    return undefined;
  }
  if (subsystem.clientId) {
    return subsystem.clientId;
  }
  try {
    return GetSubsystemEntryForSubsystem(subsystem).clientId;
  } catch (err) {
    logger.warn('Unable to resolve subsystem client id: %s', err);
    return undefined;
  }
};

export const listSubsystemAccessManagers = async (
  context: any,
  clientId?: string
) => {
  if (!clientId) {
    return [];
  }

  try {
    const noauthContext = context.createContext({ skipAccessControl: true });
    const prodEnv = await lookupProductEnvironmentServicesBySlug(
      noauthContext,
      process.env.GWA_PROD_ENV_SLUG
    );
    const envCtx = await getEnvironmentContext(context, prodEnv.id, {}, false);
    if (!envCtx?.uma2) {
      return [];
    }

    const orgGroupService = new OrgGroupService(envCtx.uma2.issuer);
    await orgGroupService.login(
      envCtx.issuerEnvConfig.clientId,
      envCtx.issuerEnvConfig.clientSecret
    );
    return await orgGroupService.listMembersForPath(
      `/access-manager/systems/${clientId}`
    );
  } catch (err) {
    logger.warn(
      'Unable to list access-manager members for subsystem %s: %s',
      clientId,
      err
    );
    return [];
  }
};

const contactsByEmail = (
  ticketContacts: { email?: string; name?: string; username?: string }[],
  roleContacts: { email?: string; name?: string; username?: string }[]
) => {
  const byEmail = new Map<
    string,
    { email?: string; name?: string; username?: string }
  >();
  // A lookup that fails (e.g. lookupUsersByNamespace) can return null
  (ticketContacts || []).concat(roleContacts || []).forEach((contact) => {
    if (contact && contact.email && !byEmail.has(contact.email)) {
      byEmail.set(contact.email, contact);
    }
  });
  return Array.from(byEmail.values());
};

const NOT_SPECIFIED = 'Not specified';

export type ConnectionActor = {
  name?: string;
  email?: string;
  namespace?: string;
};

const uiOrigin = () => {
  const url = process.env.SDX_UI_URL;
  if (!url) {
    throw new Error('SDX_UI_URL is required');
  }
  return withoutTrailingSlash(url);
};

const titledName = (entity?: { title?: string; name?: string }) => {
  const title = entity?.title?.trim();
  if (title) return title;
  const name = entity?.name?.trim();
  if (name) return name;
  return undefined;
};

const scopesFrom = (details: any): string[] | undefined => {
  if (!Array.isArray(details?.scopes)) return undefined;
  return details.scopes.filter((scope: unknown) => typeof scope === 'string');
};

const revocationRole = (
  actorNamespace?: string,
  serviceNamespace?: string,
  consumerNamespace?: string,
  clientOrganizationName?: string
) => {
  const matches = (value?: string) =>
    Boolean(actorNamespace && value && actorNamespace === value);
  if (matches(serviceNamespace)) return 'Provider access manager';
  if (matches(consumerNamespace) || matches(clientOrganizationName)) {
    return 'Client access manager';
  }
  return 'Access manager';
};

const letterCopy: Record<
  ConnectionNotificationEvent,
  { subject: (serviceLabel: string) => string; headline: string; message: string }
> = {
  created: {
    subject: () => 'Connection request requires review',
    headline: 'Connection request requires review',
    message: 'A connection request requires your review in the SDX Catalogue.',
  },
  reapproval: {
    subject: (serviceLabel) =>
      `Connection change request requires review: ${serviceLabel}`,
    headline: 'Connection change request requires review',
    message:
      'The requested access for an existing connection request has changed and requires your review in the SDX Catalogue.',
  },
  approved: {
    subject: (serviceLabel) => `Connection request approved: ${serviceLabel}`,
    headline: 'Connection request approved',
    message: 'Your connection request has been approved.',
  },
  rejected: {
    subject: (serviceLabel) => `Connection request rejected: ${serviceLabel}`,
    headline: 'Connection request rejected',
    message: 'Your connection request has been rejected.',
  },
  changesRejected: {
    subject: (serviceLabel) =>
      `Connection change request rejected: ${serviceLabel}`,
    headline: 'Connection change request rejected',
    message:
      'Your proposed connection changes were rejected. Your existing connection and access remain unchanged.',
  },
  revoked: {
    subject: (serviceLabel) => `Connection revoked: ${serviceLabel}`,
    headline: 'Connection revoked',
    message:
      'Your approved connection has been revoked. You no longer have access to this service through this connection.',
  },
};

const CLOSING_MESSAGE: Partial<Record<ConnectionNotificationEvent, string>> = {
  created:
    'Open the request in the SDX Catalogue to review the details and follow up on any service-specific onboarding, access adjustments (such as rate limiting), or data/completion expectations before deciding how to proceed.',
  reapproval:
    'Open the request in the SDX Catalogue to review the updated access details and follow up on any service-specific onboarding, access adjustments (such as rate limiting), or data/completion expectations before deciding how to proceed.',
};

const letterFlags = (event: ConnectionNotificationEvent) => {
  if (event === 'created' || event === 'reapproval') {
    return { isManagerReview: true, showEarlyLink: true };
  }
  if (event === 'approved') {
    return { showOutcomeTable: true, isApproved: true, showLateLink: true };
  }
  if (event === 'rejected' || event === 'changesRejected') {
    return { showOutcomeTable: true, showDecisionContact: true };
  }
  return { showOutcomeTable: true, showRevocationContact: true };
};

export class ConnectionRequestNotificationService {
  constructor(
    private readonly notification = new NotificationService(
      new ConfigService()
    ),
    private readonly findService = (context: any, serviceId: string) =>
      new OpenAPISpecService().findOpenAPISpecByName(context, serviceId),
    private readonly findAccessManagers = lookupUsersByNamespace,
    private readonly findRoleAccessManagers = listSubsystemAccessManagers,
    private readonly findClient = (context: any, clientId: string) =>
      new SubsystemService().findSubsystemByClientId(context, clientId),
  ) {}

  public async notifyChange({
    context,
    operation,
    existingItem,
    originalInput,
    updatedItem,
    actor,
  }: {
    context: any;
    operation: string;
    existingItem?: ConnectionRequest;
    originalInput?: Partial<ConnectionRequest>;
    updatedItem?: ConnectionRequest;
    actor?: ConnectionActor;
  }) {
    const event = getConnectionNotificationEvent(
      operation,
      existingItem,
      updatedItem,
      originalInput
    );
    if (!event) {
      return;
    }

    // A deleted connection only has its state from before the delete
    const item = updatedItem ?? existingItem;
    const template = 'connection-rqst';
    const requesterDetails = parseRequesterDetails(item.requesterDetails);
    const requester = resolveRequester(requesterDetails);

    try {
      const isManagerEvent = event === 'created' || event === 'reapproval';
      // Access managers act on the request from the service organization;
      // the requester follows it from the client organization.
      // Resolve display details for every event, even if the service was removed.
      let service;
      try {
        service = await this.findService(context, item.serviceId);
      } catch (err) {
        logger.warn(
          'Unable to resolve service details for %s: %s',
          item.serviceId,
          err
        );
      }
      let consumerSubsystem;
      try {
        consumerSubsystem = await this.findClient(context, item.clientId);
      } catch (err) {
        logger.warn(
          'Unable to resolve the consumer subsystem for %s: %s',
          item.clientId,
          err
        );
      }
      const serviceLabel = service?.title?.trim() || item.serviceId;
      const copy = letterCopy[event];
      const proposedScopes =
        event === 'reapproval'
          ? scopesFrom(
              parseJsonObject(item.proposedConfiguration).requesterDetails
            )
          : undefined;
      const scopes = (proposedScopes ?? scopesFrom(requesterDetails) ?? []).join(
        ', '
      );
      const linkParams: Array<[string, string | undefined]> = [
        [
          'org',
          isManagerEvent
            ? service?.organization?.name
            : consumerSubsystem?.organization?.name,
        ],
        ['openClient', item.clientId],
      ];
      const connectionsUrl =
        isManagerEvent
          ? catalogueUrl(uiOrigin(), '/connections', linkParams)
          : event === 'approved'
            ? catalogueUrl(uiOrigin(), '/console/common-sso', linkParams)
            : '';
      const serviceNamespace =
        service?.namespace || service?.subsystem?.namespace;
      const contextValues = {
        ...letterFlags(event),
        headline: copy.headline,
        message: copy.message,
        closingMessage: CLOSING_MESSAGE[event] || '',
        requestedBy: describeRequester(requester),
        serviceId: item.serviceId,
        serviceOrganization:
          titledName(service?.subsystem?.organization) ||
          titledName(service?.organization) ||
          NOT_SPECIFIED,
        serviceName: service?.title?.trim() || NOT_SPECIFIED,
        scopes: scopes || 'None',
        cssIntegrationId:
          requesterDetails?.client?.integrationId || NOT_SPECIFIED,
        clientOrganization:
          titledName(consumerSubsystem?.organization) || NOT_SPECIFIED,
        clientSubsystem: consumerSubsystem?.name?.trim() || NOT_SPECIFIED,
        connectionsUrl,
        actorName: actor?.name?.trim() || NOT_SPECIFIED,
        actorEmail: actor?.email?.trim() || NOT_SPECIFIED,
        actorRoleLabel: revocationRole(
          actor?.namespace,
          serviceNamespace,
          consumerSubsystem?.namespace,
          consumerSubsystem?.organization?.name
        ),
      };

      if (isManagerEvent) {
        if (!serviceNamespace) {
          logger.warn(
            'Unable to notify access managers for connection request: service namespace not found'
          );
          return;
        }

        const contacts = contactsByEmail(
          await this.findAccessManagers(
            context,
            serviceNamespace,
            'Connection.Manage'
          ),
          await this.findRoleAccessManagers(
            context,
            subsystemClientId(service?.subsystem)
          )
        );
        await Promise.all(
          contacts
            .filter((contact) => contact.email)
            .map((contact) =>
              this.notification.notify(
                {
                  email: contact.email,
                  name: firstName(contact.name),
                  username: contact.username,
                },
                {
                  template,
                  subject: copy.subject(serviceLabel),
                  context: contextValues,
                }
              )
            )
        );
        return;
      }

      if (!requester?.email) {
        logger.warn(
          'Unable to notify connection requester: requester email not found'
        );
        return;
      }

      await this.notification.notify(
        {
          email: requester.email,
          name: firstName(requester.name),
          username: requester.username || '',
        },
        {
          template,
          subject: copy.subject(serviceLabel),
          context: contextValues,
        }
      );
    } catch (err) {
      logger.error(
        'Failed processing %s connection request notification - %s',
        event,
        err
      );
    }
  }
}
