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

  function verifyLookups(members: { memberId: string; memberClass: string }[]) {
    const subsystem = uniqueSubsystemName()
    const organizations = members.map(({ memberId, memberClass }) => ({
      name: `sdx-${memberClass}-${memberId}`.toLowerCase(),
      memberId,
      memberClass,
    }))

    for (const org of organizations) {
      registerHostOrganization(org.name, org.memberId, org.memberClass).then(
        ({ apiRes: { status, body } }: any) => {
          expect(status, body.message).to.equal(200)
        }
      )
      cy.setRequestBody({
        name: org.name,
        parent: '/ca.bc.gov',
        members: [
          {
            member: { email: 'janis@testmail.com' },
            roles: ['organization-admin', 'system-admin'],
          },
        ],
      })
      cy.callAPI('ds/api/v3/organizations/ca.bc.gov/access', 'PUT').then(
        ({ apiRes: { status, body } }: any) => {
          expect(status, body.message).to.equal(204)
        }
      )
      createSubsystem(org, subsystem, ({ result }: any) => {
        expect(result).to.equal('created')
      })
    }

    for (const org of organizations) {
      const clientId = `${org.memberClass}.${org.memberId}.${subsystem}`
      cy.callAPI(`ds/api/sdx/v1/catalog/subsystems/${clientId}`, 'GET').then(
        ({ apiRes: { status, body } }: any) => {
          expect(status, body.message).to.equal(200)
          expect(body.clientId).to.equal(clientId)
          expect(body.organization.name).to.equal(org.name)
        }
      )
    }
  }

  it('distinguishes identical member IDs and subsystem names by member class', () => {
    const memberId = uuidv4().slice(0, 8).toUpperCase()
    verifyLookups([
      { memberId, memberClass: 'MIN' },
      { memberId, memberClass: 'USR' },
    ])
  })

  it('matches the complete member ID when one ID is a prefix of another', () => {
    const memberId = uuidv4().slice(0, 8).toUpperCase()
    verifyLookups([
      { memberId, memberClass: 'MIN' },
      { memberId: `${memberId}2`, memberClass: 'MIN' },
    ])
  })

  it('matches the complete member class when one class is a prefix of another', () => {
    const memberId = uuidv4().slice(0, 8).toUpperCase()
    verifyLookups([
      { memberId, memberClass: 'MIN' },
      { memberId, memberClass: 'MIN2' },
    ])
  })
})
