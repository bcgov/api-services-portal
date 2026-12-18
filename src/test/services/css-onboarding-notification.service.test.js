jest.mock(
  'juice',
  () => ({
    inlineContent: (html) => html,
  }),
  { virtual: true }
);
jest.mock(
  'nodemailer',
  () => ({
    createTransport: () => ({ sendMail: async () => undefined }),
  }),
  { virtual: true }
);

const {
  CssOnboardingNotificationService,
  cssOnboardingNotification,
} = require('../../services/notification/css-onboarding-notification.service');
const {
  NotificationService,
} = require('../../services/notification/notification.service');

const request = {
  requester: {
    displayName: 'Jane Doe',
    email: 'jane@example.gov.bc.ca',
  },
  clientId: 'partner-app',
  policyVersion: 'SDX.R1.00',
  privacyZone: 'public',
  resourceServers: [
    {
      id: 'claims',
      environment: 'dev',
      services: [
        { name: 'notes-svc', version: '2.0.0', scopes: ['Notes.Read'] },
        { name: 'claims-svc', version: '1.0.0', scopes: ['Claims.Read'] },
      ],
    },
  ],
};

const fallbackRows = [
  {
    providerOrganization: 'Not specified',
    serviceTitle: 'notes-svc',
    version: '2.0.0',
    availability: 'Non-production',
    scopes: 'Notes.Read',
  },
  {
    providerOrganization: 'Not specified',
    serviceTitle: 'claims-svc',
    version: '1.0.0',
    availability: 'Non-production',
    scopes: 'Claims.Read',
  },
];

const pendingTask = {
  ref: 'css-onboarding:integration-a',
  type: 'integrationAccessRequest-subsystemLinking',
  status: 'pending',
  title: 'Onboard integration-a (Jane Doe)',
  jsonBlob: JSON.stringify({
    integrationId: 'integration-a',
    submissionId: 'submission-1',
    request,
  }),
};

describe('CSS onboarding Task hook', () => {
  const mailConfig = {
    apsOnboardingEmail: 'ops@example.com',
    sdxUiUrl: 'http://sdx-ui.example.com/',
    apsOnboardingTicketUrl: 'https://service-desk.example.test/create',
  };

  const serviceWith = (notify, config = mailConfig) =>
    new CssOnboardingNotificationService({ notify }, () => config);

  it('sends the Tech Lead invite and the APS notice when a pending task is created', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    await serviceWith(notify).notifyChange({
      operation: 'create',
      updatedItem: pendingTask,
    });

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0][0]).toEqual({
      email: 'jane@example.gov.bc.ca',
      name: 'Jane',
      username: '',
    });
    expect(notify.mock.calls[0][1]).toEqual({
      template: 'connection-rqst',
      subject: 'CSS request ID integration-a: P2P onboarding required',
      context: {
        isOnboardingInvite: true,
        showEarlyLink: true,
        headline: 'Connection request on hold. P2P onboarding required.',
        message:
          'Your Common Hosted Single Sign-on (CSS) request includes P2P services. Before we can process your connection request for these services, we need to help you complete Peer-to-Peer (P2P) onboarding.',
        projectName: 'partner-app',
        cssRequestId: 'integration-a',
        connectionsUrl: 'http://sdx-ui.example.com/connections',
      },
    });
    expect(notify.mock.calls[1][0]).toEqual({
      email: 'ops@example.com',
      name: 'P2P Operations',
      username: '',
    });
    expect(notify.mock.calls[1][1]).toEqual({
      template: 'connection-rqst',
      subject: 'P2P onboarding needed: partner-app, CSS request ID integration-a',
      context: {
        isOperationsNotice: true,
        headline: 'Client P2P onboarding required',
        message:
          'A Common Hosted Single Sign-on (CSS) request includes P2P services and requires P2P onboarding. Processing of the service access request is on hold until onboarding and CSS request ID linking are complete.',
        projectName: 'partner-app',
        cssRequestId: 'integration-a',
        requesterName: 'Jane Doe',
        requesterEmail: 'jane@example.gov.bc.ca',
        serviceRows: fallbackRows,
        onboardingTicketUrl: mailConfig.apsOnboardingTicketUrl,
      },
    });
  });

  it('sends no email when a pending task only updates its payload', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const updated = {
      ...pendingTask,
      title: 'Onboard integration-a (Janet Doe)',
      jsonBlob: JSON.stringify({
        integrationId: 'integration-a',
        submissionId: 'submission-2',
        request: {
          ...request,
          requester: { displayName: 'Janet Doe', email: 'janet@example.gov.bc.ca' },
        },
      }),
    };

    expect(
      cssOnboardingNotification('update', pendingTask, updated)
    ).toBeUndefined();
    await serviceWith(notify).notifyChange({
      operation: 'update',
      existingItem: pendingTask,
      updatedItem: updated,
    });

    expect(notify).not.toHaveBeenCalled();
  });

  it('emails the Tech Lead when the task becomes processed', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const processed = { ...pendingTask, status: 'processed' };

    expect(cssOnboardingNotification('update', pendingTask, processed)).toBe(
      'completed'
    );
    await serviceWith(notify).notifyChange({
      operation: 'update',
      existingItem: pendingTask,
      updatedItem: processed,
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].email).toBe('jane@example.gov.bc.ca');
    expect(notify.mock.calls[0][1]).toEqual({
      template: 'connection-rqst',
      subject:
        'CSS request integration-a: P2P onboarding complete. Connection request being reviewed.',
      context: {
        isOnboardingComplete: true,
        showEarlyLink: true,
        headline: 'P2P onboarding complete. Connection request being reviewed.',
        message:
          'P2P onboarding is complete for P2P subsystem Not specified. Your connection requests for the 2 services below are now with the provider access manager for review.',
        connectionTableTitle: 'Connection requests',
        serviceRows: fallbackRows,
        connectionsUrl: 'http://sdx-ui.example.com/console/common-sso',
      },
    });
  });

  it('does not email again when a processed task is saved unchanged', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const processed = { ...pendingTask, status: 'processed' };
    await serviceWith(notify).notifyChange({
      operation: 'update',
      existingItem: processed,
      updatedItem: processed,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores tasks that are not integration onboarding', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    await serviceWith(notify).notifyChange({
      operation: 'create',
      updatedItem: { ...pendingTask, type: 'subsystemLinking' },
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it('renders the onboarding letters with their respective templates', async () => {
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = serviceWith(notify);
    await service.notifyChange({ operation: 'create', updatedItem: pendingTask });
    await service.notifyChange({
      operation: 'update',
      existingItem: pendingTask,
      updatedItem: { ...pendingTask, status: 'processed' },
    });
    const [invite, aps, done] = notify.mock.calls.map(([user, email]) =>
      renderer.templateToContent(user, email.template, email.context)
    );

    expect(invite).toContain('Hi Jane,');
    expect(invite).toContain('<h2');
    expect(invite).toContain('What happens next');
    expect(invite).toContain('Your request');
    expect(invite).toContain('Want to check your submission details and view updates?');
    expect(invite).toContain('View your submissions in the SDX Catalogue.');
    expect(invite).toContain('Note: You will be asked to sign in with B.C. government IDIR');
    expect(invite).toContain('href="http://sdx-ui.example.com/connections"');
    expect(invite).toContain('scope="row"');
    expect(invite).not.toContain('Service organization');
    expect(invite).not.toContain('?org=');
    expect(aps).not.toContain('What happens next');
    expect(aps).not.toContain('Note: You will be asked to sign in with B.C. government IDIR');
    expect(invite).toMatch(/<table[\s\S]*Project name[\s\S]*partner-app[\s\S]*CSS request ID[\s\S]*integration-a[\s\S]*<\/table>/);
    expect(aps).toContain('Hi P2P Operations,');
    expect(aps).toContain('Next steps');
    expect(aps).toContain('Requester details');
    expect(aps).toContain('Requested P2P services');
    expect(aps).toContain('Provider organization');
    expect(aps).toContain('Production or non-production');
    expect(aps).toContain('Non-production');
    expect(aps).toContain('Create onboarding ticket');
    expect(aps).not.toContain('Create onboarding ticket in JSM');
    expect(aps).toContain(`href="${mailConfig.apsOnboardingTicketUrl}"`);
    expect(aps).not.toContain('Consumer organization');
    expect(aps).not.toContain('{{');
    expect(aps).toContain('Jane Doe');
    expect(aps).toContain('jane@example.gov.bc.ca');
    expect(aps).toMatch(/notes-svc[\s\S]*Notes.Read[\s\S]*claims-svc[\s\S]*Claims.Read/);
    expect(done).toContain('P2P onboarding is complete for P2P subsystem Not specified');
    expect(done).toContain('Connection requests');
    expect(done).toContain('Organization / Ministry');
    expect(done).toContain('scope="col"');
    expect(done).toContain('The provider access manager will be in touch');
    expect(done).toContain('Note: You will be asked to sign in with B.C. government IDIR');
    expect(done).not.toContain('Common Single Sign-on');
    expect(done).not.toContain('Open Secure Data Exchange');
    expect(done).toContain('Peer-to-Peer Service');
    expect(done).toContain('API Program Services Team');
    expect(done).toContain('Province of British Columbia');
    expect(invite.match(/Secure Data Exchange/g)).toHaveLength(1);
  });

  it('uses the first name after a comma for IDIR display names', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const idirTask = {
      ...pendingTask,
      jsonBlob: JSON.stringify({
        integrationId: 'integration-a',
        request: {
          ...request,
          requester: {
            displayName: 'Smith, John CITZ:EX',
            email: 'john@example.gov.bc.ca',
          },
        },
      }),
    };
    await serviceWith(notify).notifyChange({
      operation: 'create',
      updatedItem: idirTask,
    });
    expect(notify.mock.calls[0][0].name).toBe('John');
    expect(notify.mock.calls[1][0].name).toBe('P2P Operations');
  });

  it('uses the default service desk URL when the ticket override is unset', async () => {
    const {
      DEFAULT_ONBOARDING_TICKET_URL,
    } = require('../../services/notification/css-onboarding-notification.service');
    const notify = jest.fn().mockResolvedValue(undefined);
    await serviceWith(notify, {
      ...mailConfig,
      apsOnboardingTicketUrl: '',
    }).notifyChange({ operation: 'create', updatedItem: pendingTask });
    expect(notify.mock.calls[1][1].context.onboardingTicketUrl).toBe(
      DEFAULT_ONBOARDING_TICKET_URL
    );
  });

  it('formats stored catalogue rows and links the completed requester to Common SSO', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const processed = {
      ...pendingTask,
      status: 'processed',
      jsonBlob: JSON.stringify({
        integrationId: 'integration-a',
        request,
        consumer: {
          name: 'WIDGETS-RI-UI',
          clientId: 'A&B',
          organizationName: 'user-john-smith',
        },
        serviceRows: [
          {
            providerOrganization: 'Health',
            serviceTitle: 'Notes API',
            serviceName: 'notes-svc',
            version: '2',
            environment: 'prod',
            scopes: ['A', 'B'],
          },
          {
            providerOrganization: 'Health',
            serviceTitle: 'Claims API',
            version: '1',
            environment: 'Production',
            scopes: [],
          },
          {
            serviceName: 'other-svc',
            environment: 'APSDEV',
            scopes: ['One'],
          },
        ],
      }),
    };
    await serviceWith(notify).notifyChange({
      operation: 'update',
      existingItem: pendingTask,
      updatedItem: processed,
    });
    expect(notify.mock.calls[0][1].context.message).toContain(
      'P2P subsystem WIDGETS-RI-UI'
    );
    expect(notify.mock.calls[0][1].context.message).toContain(
      'connection requests for the 3 services'
    );
    expect(notify.mock.calls[0][1].context.connectionsUrl).toBe(
      'http://sdx-ui.example.com/console/common-sso?org=user-john-smith&openClient=A%26B'
    );
    expect(notify.mock.calls[0][1].context.serviceRows).toEqual([
      {
        providerOrganization: 'Health',
        serviceTitle: 'Notes API',
        version: '2',
        availability: 'Production',
        scopes: 'A, B',
      },
      {
        providerOrganization: 'Health',
        serviceTitle: 'Claims API',
        version: '1',
        availability: 'Production',
        scopes: 'None',
      },
      {
        providerOrganization: 'Not specified',
        serviceTitle: 'other-svc',
        version: 'Not specified',
        availability: 'Non-production',
        scopes: 'One',
      },
    ]);
  });

  it('uses the singular completion sentence for one service', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const processed = {
      ...pendingTask,
      status: 'processed',
      jsonBlob: JSON.stringify({
        integrationId: 'integration-a',
        request,
        consumer: { name: 'WIDGETS-RI-UI', clientId: 'USR.JOH.SUPER-APP', organizationName: 'user-john' },
        serviceRows: [
          {
            providerOrganization: 'Health',
            serviceTitle: 'Notes API',
            version: '2',
            environment: 'dev',
            scopes: ['Read'],
          },
        ],
      }),
    };
    await serviceWith(notify).notifyChange({
      operation: 'update',
      existingItem: pendingTask,
      updatedItem: processed,
    });
    const email = notify.mock.calls[0][1];
    expect(email.context.connectionTableTitle).toBe('Connection request');
    expect(email.context.message).toBe(
      'P2P onboarding is complete for P2P subsystem WIDGETS-RI-UI. Your connection request for the service below is now with the provider access manager for review.'
    );
  });
});
