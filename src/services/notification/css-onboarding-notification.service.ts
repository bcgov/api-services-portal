import { Logger } from '../../logger';
import { ConfigService } from '../config.service';
import { NotificationConfig, EmailNotification, EmailScalar, User } from './config';
import { firstName } from './name';
import { NotificationService } from './notification.service';
import { catalogueUrl, withoutTrailingSlash } from './urls';

const logger = Logger('css-onboarding-notification.service');

const ONBOARDING_TASK_TYPE = 'integrationAccessRequest-subsystemLinking';
const ONBOARDING_TEMPLATE = 'connection-rqst';
export const DEFAULT_ONBOARDING_TICKET_URL =
  'https://dpdd.atlassian.net/servicedesk/customer/portal/1/group/2/create/665';
const NOT_SPECIFIED = 'Not specified';

type TaskItem = {
  ref?: string;
  type?: string;
  status?: string;
  jsonBlob?: string | Record<string, unknown>;
};

type OnboardingRequest = {
  clientId?: string;
  requester?: { displayName?: string; email?: string };
  resourceServers?: Array<{
    environment?: string;
    services?: Array<{ name?: string; version?: string; scopes?: string[] }>;
  }>;
};

type StoredServiceRow = {
  providerOrganization?: string;
  serviceTitle?: string;
  serviceName?: string;
  version?: string;
  environment?: string;
  scopes?: string[];
};

type StoredConsumer = {
  name?: string;
  clientId?: string;
  organizationName?: string;
};

type OnboardingBlob = {
  integrationId?: string;
  request?: OnboardingRequest;
  serviceRows?: StoredServiceRow[];
  consumer?: StoredConsumer;
};

export type CssOnboardingNotification = 'created' | 'completed';

type Mailer = {
  notify: (user: User, email: EmailNotification) => Promise<void>;
};

type OnboardingMailConfig = Pick<
  NotificationConfig,
  'apsOnboardingEmail' | 'apsOnboardingTicketUrl' | 'sdxUiUrl'
>;

type EmailServiceRow = Record<string, EmailScalar>;

export function cssOnboardingNotification(
  operation: string,
  existingItem: TaskItem | undefined,
  updatedItem: TaskItem | undefined
): CssOnboardingNotification | undefined {
  if (updatedItem?.type !== ONBOARDING_TASK_TYPE) return undefined;
  if (operation === 'create' && updatedItem.status === 'pending') {
    return 'created';
  }
  if (
    operation === 'update' &&
    existingItem?.status !== 'processed' &&
    updatedItem.status === 'processed'
  ) {
    return 'completed';
  }
  return undefined;
}

export class CssOnboardingNotificationService {
  constructor(
    private readonly notification: Mailer = new NotificationService(
      new ConfigService()
    ),
    private readonly readConfig: () => OnboardingMailConfig = () => {
      const notification = new ConfigService().getConfig().notification;
      return {
        apsOnboardingEmail: notification.apsOnboardingEmail,
        apsOnboardingTicketUrl: notification.apsOnboardingTicketUrl,
        sdxUiUrl: notification.sdxUiUrl,
      };
    }
  ) {}

  public async notifyChange({
    operation,
    existingItem,
    updatedItem,
  }: {
    operation: string;
    existingItem?: TaskItem;
    updatedItem?: TaskItem;
  }) {
    const event = cssOnboardingNotification(
      operation,
      existingItem,
      updatedItem
    );
    if (!event || !updatedItem) return;

    try {
      const blob = readBlob(updatedItem);
      if (!blob?.request) {
        logger.warn(
          'CSS onboarding notification skipped; task %s has no stored request',
          updatedItem.ref
        );
        return;
      }

      const integrationId =
        blob.integrationId || integrationIdFromRef(updatedItem.ref);
      const requester = blob.request.requester || {};
      const config = this.readConfig();

      if (event === 'created') {
        await this.notifyCreated(integrationId, requester, blob, config);
        return;
      }

      await this.notifyCompleted(integrationId, requester, blob, config);
    } catch (err) {
      logger.error('Failed processing CSS onboarding notification - %s', err);
    }
  }

  private async notifyCreated(
    integrationId: string,
    requester: { displayName?: string; email?: string },
    blob: OnboardingBlob,
    config: OnboardingMailConfig
  ) {
    const request = blob.request || {};
    const projectName = request.clientId || NOT_SPECIFIED;
    const rows = emailServiceRows(storedServiceRows(blob));
    const catalogue = withoutTrailingSlash(config.sdxUiUrl || '');
    if (requester.email) {
      await this.notification.notify(
        {
          email: requester.email,
          name: firstName(requester.displayName),
          username: '',
        },
        {
          template: ONBOARDING_TEMPLATE,
          subject: `CSS request ID ${integrationId}: P2P onboarding required`,
          context: {
            isOnboardingInvite: true,
            showEarlyLink: true,
            headline: 'Connection request on hold. P2P onboarding required.',
            message:
              'Your Common Hosted Single Sign-on (CSS) request includes P2P services. Before we can process your connection request for these services, we need to help you complete Peer-to-Peer (P2P) onboarding.',
            projectName,
            cssRequestId: integrationId,
            connectionsUrl: catalogueUrl(catalogue, '/connections'),
          },
        }
      );
    } else {
      logger.warn(
        'CSS onboarding invite skipped; requester email is missing for %s',
        integrationId
      );
    }

    const apsEmail = config.apsOnboardingEmail?.trim();
    if (!apsEmail) {
      logger.warn(
        'APS_ONBOARDING_EMAIL is unset; skipping APS onboarding notice for %s',
        integrationId
      );
      return;
    }

    await this.notification.notify(
      { email: apsEmail, name: 'P2P Operations', username: '' },
      {
        template: ONBOARDING_TEMPLATE,
        subject: `P2P onboarding needed: ${projectName}, CSS request ID ${integrationId}`,
        context: {
          isOperationsNotice: true,
          headline: 'Client P2P onboarding required',
          message:
            'A Common Hosted Single Sign-on (CSS) request includes P2P services and requires P2P onboarding. Processing of the service access request is on hold until onboarding and CSS request ID linking are complete.',
          projectName,
          cssRequestId: integrationId,
          requesterName: requester.displayName || NOT_SPECIFIED,
          requesterEmail: requester.email || NOT_SPECIFIED,
          serviceRows: rows,
          onboardingTicketUrl:
            config.apsOnboardingTicketUrl?.trim() || DEFAULT_ONBOARDING_TICKET_URL,
        },
      }
    );
  }

  private async notifyCompleted(
    integrationId: string,
    requester: { displayName?: string; email?: string },
    blob: OnboardingBlob,
    config: OnboardingMailConfig
  ) {
    if (!requester.email) {
      logger.warn(
        'CSS onboarding completion skipped; requester email is missing for %s',
        integrationId
      );
      return;
    }

    const rows = emailServiceRows(storedServiceRows(blob));
    const count = rows.length;
    const subsystemName = blob.consumer?.name?.trim() || NOT_SPECIFIED;
    const catalogue = withoutTrailingSlash(config.sdxUiUrl || '');
    const message =
      count === 1
        ? `P2P onboarding is complete for P2P subsystem ${subsystemName}. Your connection request for the service below is now with the provider access manager for review.`
        : `P2P onboarding is complete for P2P subsystem ${subsystemName}. Your connection requests for the ${count} services below are now with the provider access manager for review.`;
    await this.notification.notify(
      {
        email: requester.email,
        name: firstName(requester.displayName),
        username: '',
      },
      {
        template: ONBOARDING_TEMPLATE,
        subject: `CSS request ${integrationId}: P2P onboarding complete. Connection request being reviewed.`,
        context: {
          isOnboardingComplete: true,
          showEarlyLink: true,
          headline: 'P2P onboarding complete. Connection request being reviewed.',
          message,
          connectionTableTitle:
            count === 1 ? 'Connection request' : 'Connection requests',
          serviceRows: rows,
          connectionsUrl: catalogueUrl(catalogue, '/console/common-sso', [
            ['org', blob.consumer?.organizationName?.trim()],
            ['openClient', blob.consumer?.clientId?.trim()],
          ]),
        },
      }
    );
  }
}

function readBlob(item: TaskItem): OnboardingBlob | undefined {
  if (!item.jsonBlob) return undefined;
  if (typeof item.jsonBlob === 'object') return item.jsonBlob as OnboardingBlob;
  return JSON.parse(item.jsonBlob) as OnboardingBlob;
}

function integrationIdFromRef(ref?: string): string {
  const prefix = 'css-onboarding:';
  if (ref?.startsWith(prefix)) return ref.slice(prefix.length);
  return '';
}

function storedServiceRows(blob: OnboardingBlob): StoredServiceRow[] {
  if (Array.isArray(blob.serviceRows) && blob.serviceRows.length > 0) {
    return blob.serviceRows;
  }
  const rows: StoredServiceRow[] = [];
  for (const server of blob.request?.resourceServers || []) {
    for (const service of server.services || []) {
      rows.push({
        providerOrganization: NOT_SPECIFIED,
        serviceTitle: service.name,
        serviceName: service.name,
        version: service.version,
        environment: server.environment,
        scopes: service.scopes,
      });
    }
  }
  return rows;
}

function emailServiceRows(rows: StoredServiceRow[]): EmailServiceRow[] {
  return rows.map((row) => ({
    providerOrganization: textOr(row.providerOrganization),
    serviceTitle: textOr(row.serviceTitle, textOr(row.serviceName)),
    version: textOr(row.version),
    availability: productionLabel(row.environment),
    scopes: joinScopes(row.scopes),
  }));
}

function productionLabel(environment?: string): string {
  const value = (environment || '').trim().toLowerCase();
  return value === 'prod' || value === 'production'
    ? 'Production'
    : 'Non-production';
}

function joinScopes(scopes?: string[]): string {
  if (!Array.isArray(scopes) || scopes.length === 0) return 'None';
  return scopes.join(', ');
}

function textOr(value: string | undefined, fallback = NOT_SPECIFIED): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}
