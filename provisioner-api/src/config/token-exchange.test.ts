import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTokenExchangeEndpoints as validate } from './token-exchange.js';

const dev = 'https://dev.loginproxy.gov.bc.ca/auth/realms/standard';
const tst = 'https://test.loginproxy.gov.bc.ca/auth/realms/standard';
const entries = [dev, tst].map((issuer) => ({
  issuer,
  token_endpoint: `${issuer}/protocol/openid-connect/token`,
}));

test('preserves legacy mode and returns sorted exact mappings without mutating input', () => {
  assert.equal(validate(undefined, undefined, 'legacy', 'test'), undefined);
  const input = [entries[1], entries[0]];
  assert.deepEqual(validate(input, [dev, tst], undefined, 'test'), entries);
  assert.deepEqual(input, [entries[1], entries[0]]);
  const trailing = `${dev}/`;
  assert.deepEqual(
    validate(
      [{ issuer: trailing, token_endpoint: entries[0].token_endpoint }],
      [trailing],
      undefined,
      'test'
    ),
    [{ issuer: trailing, token_endpoint: entries[0].token_endpoint }]
  );
});

test('rejects invalid, ambiguous, duplicate, incomplete, and contradictory mappings', () => {
  const cases: [unknown, unknown, unknown][] = [
    [entries, [dev, tst], entries[0].token_endpoint],
    [null, [dev, tst], undefined],
    [{}, [dev, tst], undefined],
    [[], [dev, tst], undefined],
    [entries, [], undefined],
    [entries, undefined, undefined],
    [entries, [dev, dev], undefined],
    [entries, [dev, `${dev}/`], undefined],
    [[entries[0]], [dev, tst], undefined],
    [[entries[0], entries[0]], [dev, tst], undefined],
    [[entries[0], null], [dev, tst], undefined],
    [[{ ...entries[0], extra: true }], [dev], undefined],
    [[{ ...entries[0], issuer: `${dev}/` }], [dev], undefined],
    [
      [{ ...entries[0], token_endpoint: entries[1].token_endpoint }],
      [dev],
      undefined,
    ],
    [
      [{ ...entries[0], token_endpoint: `${dev}-other/token` }],
      [dev],
      undefined,
    ],
    [
      [{ ...entries[0], token_endpoint: `${dev}/../other/token` }],
      [dev],
      undefined,
    ],
  ];
  for (const value of [
    '',
    ' ',
    5,
    null,
    'not-a-url',
    'https:dev.example/token',
    'https:/dev.example/token',
    'https:///dev.example/token',
    'https://@dev.example/token',
    `${dev}/token#`,
    'https://dev.example/\u0000token',
    'https://dev.example/\\token',
    'file:///tmp/token',
    'https://user:password@dev.example/token',
    `${dev}/token#fragment`,
    ` ${dev}/token`,
  ]) {
    cases.push([[{ ...entries[0], token_endpoint: value }], [dev], undefined]);
    cases.push([[{ ...entries[0], issuer: value }], [value], undefined]);
  }
  for (const [mapping, trusted, legacy] of cases) {
    assert.throws(
      () => validate(mapping, trusted, legacy, 'test'),
      /P2P token exchange configuration/
    );
  }
});
