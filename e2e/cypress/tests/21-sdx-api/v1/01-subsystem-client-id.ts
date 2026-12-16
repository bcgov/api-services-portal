import { v4 as uuidv4 } from 'uuid'
import {
  createSubsystem,
  registerHostOrganization,
  uniqueSubsystemName,
} from '../../../support/sdx-commands'

describe('SDX catalog subsystem lookup by client ID', () => {
  before(() => {
    cy.loginByAuthAPI('', '').then(({ token }: any) => {
      cy.setHeaders({ 'Content-Type': 'application/json' })
      cy.setAuthorizationToken(token)
    })
  })

  it('distinguishes identical member IDs and subsystem names by member class', () => {
    const memberId = uuidv4().slice(0, 8).toUpperCase()
    const subsystem = uniqueSubsystemName()
    const organizations = ['MIN', 'USR'].map((memberClass) => ({
      name: `sdx-${memberClass}-${memberId}`.toLowerCase(),
      memberClass,
    }))

    for (const org of organizations) {
      registerHostOrganization(org.name, memberId, org.memberClass).then(
        ({ apiRes: { status, body } }: any) => {
          expect(status, body.message).to.equal(200)
        }
      )
      createSubsystem(org, subsystem, ({ result }: any) => {
        expect(result).to.equal('created')
      })
    }

    for (const org of organizations) {
      const clientId = `${org.memberClass}.${memberId}.${subsystem}`
      cy.callAPI(`ds/api/sdx/v1/catalog/subsystems/${clientId}`, 'GET').then(
        ({ apiRes: { status, body } }: any) => {
          expect(status, body.message).to.equal(200)
          expect(body.clientId).to.equal(clientId)
          expect(body.organization.name).to.equal(org.name)
        }
      )
    }
  })
})
