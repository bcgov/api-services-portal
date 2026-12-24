import {
  clearSdxUiSession,
  createConnection,
  deleteConnection,
  new_service,
  revokeConnection,
  runConnectionLifecycleAction,
  SDX_UI_URL,
  sdxUiLogin,
  updateConnection,
  waitForConnectionProvisioned,
} from '../../support/sdx-commands'

const subjectQuery = (subject: string) => `subject:"${subject}"`

describe('Notification Service - Connection Request Emails', () => {
  beforeEach(() => {
    // The SDX UI session from a previous run would otherwise still be valid
    clearSdxUiSession()
    cy.mailpitDeleteAllMessages()
    cy.fixture('toys.v1.yaml', null).as('toys.v1')
    cy.buildOrgGatewayDatasetAndProduct().then(({ org, datasetId }: any) => {
      new_service(org, `SUBSYS-${datasetId.toUpperCase()}`, (service: any) => {
        cy.wrap({
          org,
          service,
          clientId: service.subsystem.clientId,
          serviceId: service.name,
          serviceTitle: service.title || service.name,
        }).as('connectionCtx')
      })
    })
  })

  it('links the access manager to the SDX connections page for the service organization', () => {
    cy.get('@connectionCtx').then(({ org, service, clientId }: any) => {
      cy.setRequestBody({
        clientId,
        serviceId: service.name,
        policyVersion: 'SDX.R0.00',
        environment: 'dev',
      })
      cy.callAPI(`ds/api/sdx/v1/organizations/${org.name}/connections`, 'PUT').then(
        ({ apiRes: { status, body } }: any) => {
          expect(status).to.be.equal(200)
          expect(body.result).to.be.equal('created')

          const expectedUrl = `${SDX_UI_URL}/connections?${new URLSearchParams({
            org: org.name,
            openClient: clientId,
          }).toString()}`
          cy.mailpitWaitForEmail(
            subjectQuery('Connection request requires review'),
            20000
          ).then((message) => {
            cy.mailpitGetMessage(message.ID).then((details) => {
              expect(details.HTML).to.include(
                `href="${expectedUrl.replace(/&/g, '&amp;')}"`
              )
              cy.request({
                url: expectedUrl,
                followRedirect: false,
                failOnStatusCode: false,
              }).then((response) => {
                expect(response.status).to.eq(302)
                expect(
                  decodeURIComponent(String(response.headers.location))
                ).to.include(`/connections?org=${org.name}`)
                expect(
                  decodeURIComponent(String(response.headers.location))
                ).to.include(`openClient=${clientId}`)
              })

              sdxUiLogin()
              cy.visit(expectedUrl)
              cy.contains('summary', clientId, { timeout: 20000 })
                .should('contain.text', 'Action required')
                .closest('details')
                .should('have.attr', 'open')
              cy.contains(service.name)
                .closest('article')
                .within(() => {
                  cy.contains('Not ready').should('be.visible')
                  cy.contains('Approve / Reject').should('be.visible')
                })
            })
          })
        }
      )
    })
  })

  // A connection must be inactive, and its gateway config removed by the
  // provisioner, before it can be deleted. Rejecting or revoking an active
  // connection is therefore a deactivate followed by a delete, and each user
  // action should still send the requester a single email.
  describe('requester emails', () => {
    it('sends one rejected email when a pending request is deleted', () => {
      cy.get('@connectionCtx').then(({ org, clientId, serviceId, serviceTitle }: any) => {
        // The SDX UI creates requests inactive and rejects them with a delete
        createConnection(
          org,
          clientId,
          serviceId,
          (id: string) => {
            deleteConnection(org, id)
            cy.mailpitAssertMessageCount(
              subjectQuery(`Connection request rejected: ${serviceTitle}`),
              1
            )
            cy.mailpitAssertMessageCount(
              subjectQuery(`Connection revoked: ${serviceTitle}`),
              0,
              1000
            )
          },
          { isActive: false }
        )
      })
    })

    it('sends one revoked email when an approved connection is revoked', () => {
      cy.get('@connectionCtx').then(({ org, clientId, serviceId, serviceTitle }: any) => {
        createConnection(
          org,
          clientId,
          serviceId,
          (id: string) => {
            updateConnection(org, clientId, serviceId, { isApproved: true })
            runConnectionLifecycleAction(org, id, 'activate')
            waitForConnectionProvisioned(org, id)
            cy.mailpitAssertMessageCount(
              subjectQuery(`Connection request approved: ${serviceTitle}`),
              1
            )

            revokeConnection(org, id)
            cy.mailpitAssertMessageCount(
              subjectQuery(`Connection revoked: ${serviceTitle}`),
              1
            )
          },
          { isActive: false }
        )
      })
    })
  })
})
