jest.mock('../../services/keystone', () => ({
  lookupProductEnvironmentServicesBySlug: jest.fn(),
  lookupUsersByNamespace: jest.fn(),
}));
jest.mock('../../services/workflow/get-namespaces', () => ({
  getEnvironmentContext: jest.fn(),
}));
jest.mock('../../services/org-groups/org-group-service', () => ({
  OrgGroupService: jest.fn(),
}));

const {
  lookupProductEnvironmentServicesBySlug,
} = require('../../services/keystone');
const {
  getEnvironmentContext,
} = require('../../services/workflow/get-namespaces');
const {
  OrgGroupService,
} = require('../../services/org-groups/org-group-service');
const {
  ConnectionRequestNotificationService,
  getConnectionNotificationEvent,
  listSubsystemAccessManagers,
} = require('../../services/notification/connection-request-notification.service');
const {
  NotificationService,
} = require('../../services/notification/notification.service');

describe('ConnectionRequestNotificationService', () => {
  const connection = {
    clientId: 'LAB.MIN.CLIENT',
    serviceId: 'LAB.MIN.SERVICE.v1',
    environment: 'prod',
    policyVersion: 'SDX.R1.00',
    requesterDetails: JSON.stringify({
      scopes: ['service:read', 'service:write'],
      requester: {
        name: 'Request User',
        email: 'requester@example.com',
      },
      client: {
        clientId: 'css-client',
        integrationId: 'css-integration',
        privacyZone: 'citizen',
      },
    }),
    isApproved: false,
    isActive: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SDX_UI_URL = 'http://sdx-ui.example.com/';
  });

  it.each([
    ['created', 'create', undefined, connection, {}],
    [
      'reapproval',
      'update',
      { ...connection, isApproved: true, proposedConfiguration: '{}' },
      {
        ...connection,
        isApproved: true,
        proposedConfiguration: JSON.stringify({ requesterDetails: { scopes: ['read'] } }),
      },
      { proposedConfiguration: { requesterDetails: { scopes: ['read'] } } },
    ],
    [
      'approved',
      'update',
      {
        ...connection,
        isApproved: true,
        proposedConfiguration: JSON.stringify({ requesterDetails: { scopes: ['read'] } }),
      },
      { ...connection, isApproved: true, proposedConfiguration: '{}' },
      { requesterDetails: { scopes: ['read'] }, proposedConfiguration: {} },
    ],
    [
      'changesRejected',
      'update',
      {
        ...connection,
        isApproved: true,
        proposedConfiguration: JSON.stringify({ requesterDetails: { scopes: ['read'] } }),
      },
      { ...connection, isApproved: true, proposedConfiguration: '{}' },
      { proposedConfiguration: {} },
    ],
    [
      'approved',
      'update',
      connection,
      { ...connection, isApproved: true },
      { isApproved: true },
    ],
    ['revoked', 'delete', { ...connection, isApproved: true, isActive: false }, undefined, {}],
    ['rejected', 'delete', { ...connection, isActive: false }, undefined, {}],
    [undefined, 'update', connection, { ...connection, isActive: false }, { isActive: false }],
    [undefined, 'update', undefined, connection, {}],
    [undefined, 'unknown', connection, connection, {}],
  ])(
    'identifies the %s lifecycle event',
    (expected, operation, existingItem, updatedItem, originalInput) => {
      expect(
        getConnectionNotificationEvent(
          operation,
          existingItem,
          updatedItem,
          originalInput
        )
      ).toBe(expected);
    }
  );

  it('renders escaped connection context in notification templates', () => {
    const service = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });

    const content = service.templateToContent(
      { name: 'Portal <User>' },
      'connection-rqst',
      {
        showOutcomeTable: true,
        showLateLink: true,
        headline: 'Connection request approved',
        message: 'Your connection request has been approved.',
        serviceOrganization: 'CLIENT<&>',
        serviceName: 'ZONE<&>',
        serviceId: 'SERVICE',
        scopes: 'Jane <jane@example.com>',
        connectionsUrl: 'https://api.example.com/connections?x=1&y=2',
      }
    );

    expect(content).toContain('Portal &lt;User&gt;');
    expect(content).toContain('CLIENT&lt;&amp;&gt;');
    expect(content).toContain('ZONE&lt;&amp;&gt;');
    expect(content).toContain('Jane &lt;jane@example.com&gt;');
    expect(content).toContain('Service organization');
    expect(content).toContain('scope="row"');
    expect(content).not.toContain('Common Single Sign-on');
    expect(content).toContain('Secure Data Exchange');
    expect(content).toContain('Peer-to-Peer Service');
    expect(content).toContain('API Program Services Team');
    expect(content).toContain('View request');
    expect(content).toContain('Connection request approved');
    expect(content).toContain('Your connection request has been approved.');
    expect(content).toContain(
      'href="https://api.example.com/connections?x=1&amp;y=2"'
    );
    expect(content).not.toContain('Open Secure Data Exchange');
    expect(content).toMatch(/<a[^>]*class="button"[^>]*style="[^"]*color:\s*(?:#ffffff|white)/i);
    expect(content).toMatch(/<th[^>]*style="[^"]*color:\s*#606060/i);
    expect(content).toContain('a:focus{outline:2px solid #013366 !important');
    expect(content).not.toContain('a.button:focus');
    expect(content.indexOf('a:focus')).toBeLessThan(content.indexOf('</head>'));
    expect(content.indexOf('<body')).toBeLessThan(content.lastIndexOf('a:focus'));
  });

  it('keeps each letter inside its own blocks', () => {
    const service = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const rejected = service.templateToContent(
      { name: 'User' },
      'connection-rqst',
      {
        showOutcomeTable: true,
        showDecisionContact: true,
        headline: 'Connection request rejected',
        message: 'Your connection request has been rejected.',
        serviceId: 'SERVICE',
        actorName: 'Not specified',
        actorEmail: 'Not specified',
        actorRoleLabel: 'Access manager',
      }
    );
    const review = service.templateToContent(
      { name: 'User' },
      'connection-rqst',
      {
        isManagerReview: true,
        showEarlyLink: true,
        headline: 'Connection request requires review',
        message: 'A connection request requires your review in the SDX Catalogue.',
        connectionsUrl: 'https://api.example.com/connections',
        serviceId: 'SERVICE',
        clientOrganization: 'Consumer Ministry',
      }
    );

    expect(rejected).not.toContain('Common Single Sign-on');
    expect(rejected).not.toContain('{{#if');
    expect(rejected).not.toContain('{{/if}}');
    expect(rejected).not.toContain('button-table');
    expect(rejected).not.toContain('View request');
    expect(rejected).not.toContain('B.C. government IDIR');
    expect(rejected).toContain('contact the individual who made this decision');
    expect(rejected).toContain('Access manager');
    expect(rejected).not.toContain('Provider access manager');
    expect(review).toContain('View request');
    expect(review).toContain('Client organization');
    expect(review).toContain('B.C. government IDIR');
    expect(review).not.toContain('contact the individual who revoked access');
    expect(review).not.toContain('{{#if');
  });

  it('does not expand placeholders injected through context values', () => {
    const service = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });

    const content = service.templateToContent(
      { name: 'Portal User' },
      'connection-rqst',
      {
        showOutcomeTable: true,
        serviceId: '{{connectionsUrl}}',
        connectionsUrl: 'https://api.example.com/connections',
      }
    );

    expect(content).toContain('{{connectionsUrl}}');
    expect(content).toContain('{{headline}}');
    expect(content).not.toContain('https://api.example.com/connections');
  });

  it('notifies Connection.Manage users when a request is created', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const findService = jest.fn().mockResolvedValue({
      namespace: 'service-gateway',
      organization: { name: 'ministry-of-citz' },
      subsystem: { clientId: 'LAB.MIN.CLIENT' },
    });
    const findAccessManagers = jest.fn().mockResolvedValue([
      {
        name: 'Access Manager',
        username: 'manager',
        email: 'manager@example.com',
      },
    ]);
    const findRoleAccessManagers = jest.fn().mockResolvedValue([]);
    const findClient = jest.fn().mockResolvedValue({
      name: 'WIDGETS-RI-UI',
      namespace: 'consumer-ns',
      organization: { title: 'Consumer Ministry', name: 'consumer-org' },
    });
    const service = new ConnectionRequestNotificationService(
      { notify },
      findService,
      findAccessManagers,
      findRoleAccessManagers,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'create',
      updatedItem: connection,
    });

    expect(findAccessManagers).toHaveBeenCalledWith(
      {},
      'service-gateway',
      'Connection.Manage'
    );
    expect(findRoleAccessManagers).toHaveBeenCalledWith({}, 'LAB.MIN.CLIENT');
    expect(findClient).toHaveBeenCalledWith({}, 'LAB.MIN.CLIENT');
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'manager@example.com', name: 'Access' }),
      expect.objectContaining({
        template: 'connection-rqst',
        subject: 'Connection request requires review',
        context: expect.objectContaining({
          isManagerReview: true,
          showEarlyLink: true,
          cssIntegrationId: 'css-integration',
          requestedBy: 'Request User (requester@example.com)',
          clientOrganization: 'Consumer Ministry',
          clientSubsystem: 'WIDGETS-RI-UI',
          serviceId: 'LAB.MIN.SERVICE.v1',
          serviceOrganization: 'ministry-of-citz',
          connectionsUrl:
            'http://sdx-ui.example.com/connections?org=ministry-of-citz&openClient=LAB.MIN.CLIENT',
          headline: 'Connection request requires review',
        }),
      })
    );
  });

  const findClient = jest
    .fn()
    .mockResolvedValue({ organization: { name: 'ministry-of-client' } });

  it('notifies the requester when a request is approved', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const findService = jest.fn().mockResolvedValue({
      organization: { id: 'provider-id', name: 'provider-org' },
      subsystem: { organization: { name: 'provider-org', title: 'Provider Ministry' } },
      title: 'Provider API',
    });
    const service = new ConnectionRequestNotificationService(
      { notify },
      findService,
      undefined,
      undefined,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      updatedItem: { ...connection, isApproved: true },
    });

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'requester@example.com' }),
      expect.objectContaining({
        template: 'connection-rqst',
        subject: 'Connection request approved: Provider API',
        context: expect.objectContaining({
          headline: 'Connection request approved',
          message: 'Your connection request has been approved.',
          serviceOrganization: 'Provider Ministry',
          serviceName: 'Provider API',
          scopes: 'service:read, service:write',
          showLateLink: true,
          connectionsUrl:
            'http://sdx-ui.example.com/console/common-sso?org=ministry-of-client&openClient=LAB.MIN.CLIENT',
        }),
      })
    );
    expect(findClient).toHaveBeenCalledWith({}, 'LAB.MIN.CLIENT');
    expect(findService).toHaveBeenCalledWith({}, 'LAB.MIN.SERVICE.v1');
    const [recipient, email] = notify.mock.calls[0];
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const content = renderer.templateToContent(recipient, email.template, email.context);
    expect(content).toContain('Service name');
    expect(content).toContain('Provider API');
    expect(content).toContain('Provider Ministry');
    expect(content).toContain('about a minute');
    expect(content).toContain('Note: You will be asked to sign in with B.C. government IDIR');
    expect(content).not.toContain('Common Single Sign-on');
  });

  it.each([
    ['untitled service', { name: 'LAB.MIN.SERVICE.v1', organization: { name: 'provider-org' } }, 'provider-org'],
    ['nested organization slug', { subsystem: { organization: { name: 'nested-org' } } }, 'nested-org'],
    ['removed service', undefined, 'Not specified'],
  ])('renders approval details safely for %s', async (_, result, organization) => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const findService = result
      ? jest.fn().mockResolvedValue(result)
      : jest.fn().mockRejectedValue(new Error('OpenAPI Spec not found'));
    const service = new ConnectionRequestNotificationService(
      { notify }, findService, undefined, undefined, findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      updatedItem: { ...connection, isApproved: true },
    });

    expect(notify).toHaveBeenCalledTimes(1);
    const [recipient, email] = notify.mock.calls[0];
    expect(email.context.serviceOrganization).toBe(organization);
    expect(email.context.serviceName).toBe('Not specified');
    expect(email.subject).toBe(
      'Connection request approved: LAB.MIN.SERVICE.v1'
    );
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const content = renderer.templateToContent(recipient, email.template, email.context);
    expect(content).toContain('Service name');
    expect(content).toContain('Not specified');
    expect(content).toContain(organization);
    expect(content).toContain('LAB.MIN.SERVICE.v1');
  });

  it('supports the R1 requester string shape', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      undefined,
      undefined,
      undefined,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      originalInput: { isApproved: true },
      updatedItem: {
        ...connection,
        isApproved: true,
        requesterDetails: JSON.stringify({
          requester: 'requester@example.com',
          client: { clientId: 'css-client' },
        }),
      },
    });

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'requester@example.com',
        name: 'requester@example.com',
      }),
      expect.objectContaining({
        template: 'connection-rqst',
        context: expect.objectContaining({
          headline: 'Connection request approved',
        }),
      })
    );
  });

  it('supports the R1 requester name with a separate requesterEmail', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      undefined,
      undefined,
      undefined,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      updatedItem: {
        ...connection,
        isApproved: true,
        requesterDetails: JSON.stringify({
          requester: 'Jane Requester',
          requesterEmail: 'jane@example.com',
        }),
      },
    });

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'jane@example.com',
        name: 'Jane',
      }),
      expect.objectContaining({
        context: expect.objectContaining({
          requestedBy: 'Jane Requester (jane@example.com)',
        }),
      })
    );
  });

  it('does not notify a requester that has a name but no email', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      undefined,
      undefined,
      undefined,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      updatedItem: {
        ...connection,
        isApproved: true,
        requesterDetails: JSON.stringify({ requester: 'Jane Requester' }),
      },
    });

    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies the requester when a pending request is deleted', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      undefined,
      undefined,
      undefined,
      findClient
    );

    await service.notifyChange({
      context: {},
      operation: 'delete',
      existingItem: { ...connection, isActive: false },
    });

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'requester@example.com' }),
      expect.objectContaining({
        subject: 'Connection request rejected: LAB.MIN.SERVICE.v1',
        context: expect.objectContaining({
          headline: 'Connection request rejected',
          message: 'Your connection request has been rejected.',
          serviceId: 'LAB.MIN.SERVICE.v1',
          connectionsUrl: '',
          showDecisionContact: true,
        }),
      })
    );
  });

  it.each(['rejected', 'revoked'])('omits the button from %s emails', async (event) => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify }, undefined, undefined, undefined, findClient
    );
    await service.notifyChange({
      context: {},
      operation: 'delete',
      existingItem: {
        ...connection,
        isApproved: event === 'revoked',
        isActive: false,
      },
    });

    expect(notify).toHaveBeenCalledTimes(1);
    const email = notify.mock.calls[0][1];
    expect(email.context.connectionsUrl).toBe('');
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const content = renderer.templateToContent(
      notify.mock.calls[0][0], email.template, email.context
    );
    expect(content).not.toContain('button-table');
    expect(content).not.toContain('View activity');
    expect(content).not.toContain('View request');
    expect(content).not.toContain('B.C. government IDIR');
    expect(content).toContain(email.context.headline);
    expect(content).toContain('Peer-to-Peer Service');
    expect(content).not.toContain('Open Secure Data Exchange');
    if (event === 'revoked') {
      expect(content).toContain('contact the individual who revoked access');
      expect(content).toContain('Access manager');
    } else {
      expect(content).toContain('contact the individual who made this decision');
      expect(content).toContain(email.context.actorRoleLabel);
    }
  });

  describe('requester and link edge cases', () => {
    const newService = (overrides = {}) => {
      const notify = jest.fn().mockResolvedValue(undefined);
      const findService = jest.fn().mockResolvedValue({
        namespace: 'service-gateway',
        organization: { name: 'ministry-of-citz' },
        subsystem: { clientId: 'LAB.MIN.CLIENT' },
      });
      const findAccessManagers = jest
        .fn()
        .mockResolvedValue([{ name: 'Manager', email: 'manager@example.com' }]);
      const findRoleAccessManagers = jest.fn().mockResolvedValue([]);
      const service = new ConnectionRequestNotificationService(
        { notify },
        overrides.findService || findService,
        findAccessManagers,
        findRoleAccessManagers,
        overrides.findClient || findClient
      );
      return { service, notify, findRoleAccessManagers };
    };

    const created = (requesterDetails) => ({
      context: {},
      operation: 'create',
      updatedItem: { ...connection, requesterDetails },
    });

    it('shows the requester as not specified when details are invalid JSON', async () => {
      const { service, notify } = newService();

      await service.notifyChange(created('not json'));

      expect(notify).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          context: expect.objectContaining({
            requestedBy: 'Not specified',
            cssIntegrationId: 'Not specified',
            clientSubsystem: 'Not specified',
          }),
        })
      );
    });

    it('uses requesterEmail when there is no requester', async () => {
      const { service, notify } = newService();

      await service.notifyChange(
        created(JSON.stringify({ requesterEmail: 'only@example.com' }))
      );

      expect(notify).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          context: expect.objectContaining({ requestedBy: 'only@example.com' }),
        })
      );
    });

    it('uses a requester string that is an email address as the email', async () => {
      const { service, notify } = newService();

      await service.notifyChange(
        created(JSON.stringify({ requester: 'string@example.com' }))
      );

      expect(notify).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          context: expect.objectContaining({
            requestedBy: 'string@example.com',
          }),
        })
      );
    });

    it('links without an organization when the client cannot be found', async () => {
      const { service, notify } = newService({
        findClient: jest
          .fn()
          .mockRejectedValue(new Error('Subsystem not found')),
      });

      await service.notifyChange({
        context: {},
        operation: 'update',
        existingItem: connection,
        updatedItem: { ...connection, isApproved: true },
      });

      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'requester@example.com' }),
        expect.objectContaining({
          context: expect.objectContaining({
            connectionsUrl:
              'http://sdx-ui.example.com/console/common-sso?openClient=LAB.MIN.CLIENT',
          }),
        })
      );
    });

    it('still notifies role access managers when the namespace lookup returns null', async () => {
      const notify = jest.fn().mockResolvedValue(undefined);
      const service = new ConnectionRequestNotificationService(
        { notify },
        jest.fn().mockResolvedValue({
          namespace: 'service-gateway',
          organization: { name: 'ministry-of-citz' },
          subsystem: { clientId: 'LAB.MIN.CLIENT' },
        }),
        jest.fn().mockResolvedValue(null),
        jest
          .fn()
          .mockResolvedValue([
            { name: 'Role Manager', email: 'role@example.com' },
          ])
      );

      await service.notifyChange(created(connection.requesterDetails));

      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'role@example.com' }),
        expect.anything()
      );
    });

    it('does not notify access managers when the service has no namespace', async () => {
      const { service, notify } = newService({
        findService: jest.fn().mockResolvedValue({}),
      });

      await service.notifyChange(created(connection.requesterDetails));

      expect(notify).not.toHaveBeenCalled();
    });

    it('resolves the subsystem client id when the service subsystem has none', async () => {
      const subsystem = {
        name: 'SUBSYS',
        namespace: 'gw',
        privacyZone: 'citizen',
        integrations: [],
        organization: {
          name: 'org',
          title: 'Org',
          description: 'd',
          tags: JSON.stringify(['member_class:LAB', 'member_id:MIN']),
        },
      };
      const { service, findRoleAccessManagers } = newService({
        findService: jest
          .fn()
          .mockResolvedValue({ namespace: 'gw', subsystem }),
      });

      await service.notifyChange(created(connection.requesterDetails));

      expect(findRoleAccessManagers).toHaveBeenCalledWith({}, 'LAB.MIN.SUBSYS');
    });

    it('skips role access managers when the service has no subsystem', async () => {
      const { service, findRoleAccessManagers } = newService({
        findService: jest.fn().mockResolvedValue({ namespace: 'gw' }),
      });

      await service.notifyChange(created(connection.requesterDetails));

      expect(findRoleAccessManagers).toHaveBeenCalledWith({}, undefined);
    });

    it('continues without role access managers when the subsystem client id cannot be resolved', async () => {
      const { service, notify, findRoleAccessManagers } = newService({
        findService: jest.fn().mockResolvedValue({
          namespace: 'gw',
          subsystem: { name: 'broken' },
        }),
      });

      await service.notifyChange(created(connection.requesterDetails));

      expect(findRoleAccessManagers).toHaveBeenCalledWith({}, undefined);
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'manager@example.com' }),
        expect.anything()
      );
    });

    it('does not throw when sending the notification fails', async () => {
      const { service, notify } = newService();
      notify.mockRejectedValue(new Error('smtp down'));

      await expect(
        service.notifyChange(created(connection.requesterDetails))
      ).resolves.toBeUndefined();
    });
  });

  it('shows proposed scopes when changed access needs review again', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const findService = jest.fn().mockResolvedValue({
      namespace: 'service-gateway',
      title: 'Provider API',
      organization: { name: 'ministry-of-citz' },
      subsystem: { clientId: 'PROVIDER.CLIENT', namespace: 'service-gateway' },
    });
    const service = new ConnectionRequestNotificationService(
      { notify },
      findService,
      jest.fn().mockResolvedValue([
        { name: 'Smith, John CITZ:EX', email: 'john@example.com' },
      ]),
      jest.fn().mockResolvedValue([]),
      jest.fn().mockResolvedValue({ name: 'WIDGETS-RI-UI' })
    );

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: { ...connection, isApproved: true, proposedConfiguration: '{}' },
      originalInput: {
        proposedConfiguration: { requesterDetails: { scopes: ['read'] } },
      },
      updatedItem: {
        ...connection,
        isApproved: true,
        proposedConfiguration: JSON.stringify({
          requesterDetails: { scopes: ['read'] },
        }),
      },
    });

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'John', email: 'john@example.com' }),
      expect.objectContaining({
        subject: 'Connection change request requires review: Provider API',
        context: expect.objectContaining({
          headline: 'Connection change request requires review',
          scopes: 'read',
          clientSubsystem: 'WIDGETS-RI-UI',
          showEarlyLink: true,
        }),
      })
    );
  });

  it('omits the button when proposed changes are rejected', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      undefined,
      undefined,
      undefined,
      findClient
    );
    await service.notifyChange({
      context: {},
      actor: { name: 'Ada Manager', email: 'ada@example.com', namespace: 'anywhere' },
      operation: 'update',
      existingItem: {
        ...connection,
        isApproved: true,
        proposedConfiguration: JSON.stringify({ requesterDetails: { scopes: ['read'] } }),
      },
      originalInput: { proposedConfiguration: {} },
      updatedItem: { ...connection, isApproved: true, proposedConfiguration: '{}' },
    });

    const email = notify.mock.calls[0][1];
    expect(email.subject).toBe(
      'Connection change request rejected: LAB.MIN.SERVICE.v1'
    );
    expect(email.context.connectionsUrl).toBe('');
    expect(email.context.showDecisionContact).toBe(true);
    expect(email.context.actorName).toBe('Ada Manager');
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const content = renderer.templateToContent(
      notify.mock.calls[0][0],
      email.template,
      email.context
    );
    expect(content).not.toContain('button-table');
    expect(content).toContain('Your existing connection and access remain unchanged.');
    expect(content).toContain('Ada Manager');
    expect(content).toContain(email.context.actorRoleLabel);
    expect(content).toContain('contact the individual who made this decision');
  });

  it('labels a client who cancels a pending request as the client access manager', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService(
      { notify },
      jest.fn().mockResolvedValue({ namespace: 'service-gateway' }),
      undefined,
      undefined,
      jest.fn().mockResolvedValue({
        namespace: 'consumer-ns',
        organization: { name: 'client-org' },
      })
    );
    await service.notifyChange({
      context: {},
      actor: {
        name: 'Casey Client',
        email: 'casey@example.com',
        namespace: 'consumer-ns',
      },
      operation: 'delete',
      existingItem: { ...connection, isActive: false },
    });

    const email = notify.mock.calls[0][1];
    expect(email.subject).toBe('Connection request rejected: LAB.MIN.SERVICE.v1');
    expect(email.context.actorRoleLabel).toBe('Client access manager');
    const renderer = new NotificationService({
      getConfig: () => ({ notification: { enabled: false } }),
    });
    const content = renderer.templateToContent(
      notify.mock.calls[0][0],
      email.template,
      email.context
    );
    expect(content).toContain('Client access manager');
    expect(content).toContain('Casey Client');
    expect(content).not.toContain('Provider access manager');
  });

  it.each([
    ['service namespace', 'service-gateway', 'consumer-ns', 'client-org', 'Provider access manager'],
    ['consumer namespace', 'consumer-ns', 'consumer-ns', 'client-org', 'Client access manager'],
    ['client organization name', 'client-org', 'another-ns', 'client-org', 'Client access manager'],
    ['anyone else', 'other', 'another-ns', 'client-org', 'Access manager'],
  ])(
    'labels the person who revoked access by %s',
    async (_label, actorNamespace, consumerNamespace, organizationName, role) => {
      const notify = jest.fn().mockResolvedValue(undefined);
      const service = new ConnectionRequestNotificationService(
        { notify },
        jest.fn().mockResolvedValue({ namespace: 'service-gateway' }),
        undefined,
        undefined,
        jest.fn().mockResolvedValue({
          namespace: consumerNamespace,
          organization: { name: organizationName },
        })
      );
      await service.notifyChange({
        context: {},
        actor: {
          name: actorNamespace === 'other' && role === 'Access manager' ? '' : 'Sam Revoker',
          email: role === 'Access manager' ? '' : 'sam@example.com',
          namespace: actorNamespace,
        },
        operation: 'delete',
        existingItem: { ...connection, isApproved: true, isActive: false },
      });
      const email = notify.mock.calls[0][1];
      expect(email.subject).toBe('Connection revoked: LAB.MIN.SERVICE.v1');
      expect(email.context.actorRoleLabel).toBe(role);
      expect(email.context.connectionsUrl).toBe('');
      if (role === 'Access manager') {
        expect(email.context.actorName).toBe('Not specified');
        expect(email.context.actorEmail).toBe('Not specified');
      }
    }
  );

  it('does not notify for an unrelated update', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = new ConnectionRequestNotificationService({ notify });

    await service.notifyChange({
      context: {},
      operation: 'update',
      existingItem: connection,
      updatedItem: { ...connection, environment: 'test' },
    });

    expect(notify).not.toHaveBeenCalled();
  });
});

describe('listSubsystemAccessManagers', () => {
  const context = {
    createContext: jest.fn().mockReturnValue({ noauth: true }),
  };
  let login, listMembersForPath;

  beforeEach(() => {
    jest.clearAllMocks();
    context.createContext.mockReturnValue({ noauth: true });
    lookupProductEnvironmentServicesBySlug.mockResolvedValue({ id: 'env-1' });
    getEnvironmentContext.mockResolvedValue({
      uma2: { issuer: 'http://keycloak/realms/master' },
      issuerEnvConfig: { clientId: 'gwa', clientSecret: 'secret' },
    });
    login = jest.fn().mockResolvedValue(undefined);
    listMembersForPath = jest
      .fn()
      .mockResolvedValue([{ name: 'Role Member', email: 'role@example.com' }]);
    OrgGroupService.mockImplementation(() => ({
      login,
      listMembersForPath,
    }));
  });

  it('returns no members without a client id', async () => {
    expect(await listSubsystemAccessManagers(context)).toEqual([]);
    expect(OrgGroupService).not.toHaveBeenCalled();
  });

  it('lists the members of the subsystem access-manager group', async () => {
    const members = await listSubsystemAccessManagers(
      context,
      'LAB.MIN.CLIENT'
    );

    expect(members).toEqual([
      { name: 'Role Member', email: 'role@example.com' },
    ]);
    expect(OrgGroupService).toHaveBeenCalledWith(
      'http://keycloak/realms/master'
    );
    expect(login).toHaveBeenCalledWith('gwa', 'secret');
    expect(listMembersForPath).toHaveBeenCalledWith(
      '/access-manager/systems/LAB.MIN.CLIENT'
    );
  });

  it('returns no members when the environment has no UMA2 configuration', async () => {
    getEnvironmentContext.mockResolvedValue({});

    expect(
      await listSubsystemAccessManagers(context, 'LAB.MIN.CLIENT')
    ).toEqual([]);
    expect(OrgGroupService).not.toHaveBeenCalled();
  });

  it('returns no members when the lookup fails', async () => {
    listMembersForPath.mockRejectedValue(new Error('keycloak unavailable'));

    expect(
      await listSubsystemAccessManagers(context, 'LAB.MIN.CLIENT')
    ).toEqual([]);
  });
});
