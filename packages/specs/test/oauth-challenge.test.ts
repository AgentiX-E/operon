import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAUTH_PROTECTED_RESOURCE_PATH, AUTH_CHALLENGE_LIMITS, AUTH_CHALLENGE_ERRORS,
  isScopeToken, normalizeScopes, protectedResourceMetadataUrl, buildBearerChallenge,
  normalizeProtectedResourceMetadata,
} from '../dist/index.js';

test('scope tokens and scope lists follow the RFC 6749 NQCHAR alphabet', () => {
  assert.equal(OAUTH_PROTECTED_RESOURCE_PATH, '/.well-known/oauth-protected-resource');
  assert.deepEqual([...AUTH_CHALLENGE_ERRORS], ['invalid_request', 'invalid_token', 'insufficient_scope']);
  assert.deepEqual({ ...AUTH_CHALLENGE_LIMITS }, {
    realmChars: 64, descriptionChars: 256, scopeTokens: 16, scopeTokenChars: 128,
    resourceUrlChars: 2048, authorizationServers: 8,
  });
  for (const good of ['read', 'orders:write', 'urn:example:scope', 'a-b_c.d~e!']) {
    assert.equal(isScopeToken(good), true, good);
  }
  assert.equal(isScopeToken('x'.repeat(128)), true);
  for (const bad of ['', 'a b', 'a"b', 'a\\b', 'a\nb', 'ü', 5, null, undefined, 'x'.repeat(129)]) {
    assert.equal(isScopeToken(bad), false, String(bad));
  }
  const two = normalizeScopes(['read', 'orders:write']);
  assert.deepEqual(two, ['read', 'orders:write']);
  assert.equal(Object.isFrozen(two), true);
  assert.equal(normalizeScopes(Array.from({ length: 16 }, (_, i) => `s${i}`))?.length, 16);
  for (const bad of [
    null, 'read', [], [5], ['read', 'read'], ['read', ''], ['has space'],
    Array.from({ length: 17 }, (_, i) => `s${i}`),
  ]) {
    assert.equal(normalizeScopes(bad), null, JSON.stringify(bad));
  }
});

test('protected resource metadata url is derived from the resource identifier per RFC 9728', () => {
  assert.equal(
    protectedResourceMetadataUrl('https://gw.example'),
    'https://gw.example/.well-known/oauth-protected-resource',
  );
  assert.equal(
    protectedResourceMetadataUrl('https://gw.example/'),
    'https://gw.example/.well-known/oauth-protected-resource',
  );
  assert.equal(
    protectedResourceMetadataUrl('https://gw.example/operon'),
    'https://gw.example/.well-known/oauth-protected-resource/operon',
  );
  assert.equal(
    protectedResourceMetadataUrl('https://gw.example/operon/'),
    'https://gw.example/.well-known/oauth-protected-resource/operon/',
  );
  assert.equal(
    protectedResourceMetadataUrl('http://GW.example:80/api?x=1'),
    'http://gw.example/.well-known/oauth-protected-resource/api?x=1',
  );
  assert.equal(
    protectedResourceMetadataUrl('https://gw.example/?x=1'),
    'https://gw.example/.well-known/oauth-protected-resource?x=1',
  );
  for (const bad of [
    '', 'operon', 'ftp://gw.example', 'https://user:pw@gw.example', 'https://gw.example/x#frag',
    'https://gw.example:99999', 'https://gw.example/a b', 'https://gw.example/a"b', 'https://gw.example/a\\b',
    `https://gw.example/${'x'.repeat(2040)}`, 5, null,
  ]) {
    assert.equal(protectedResourceMetadataUrl(bad), null, String(bad));
  }
});

test('protected resource metadata accepts a closed RFC 9728 document', () => {
  const minimal = normalizeProtectedResourceMetadata({ resource: 'https://gw.example' });
  assert.deepEqual(minimal, {
    resource: 'https://gw.example',
    bearer_methods_supported: ['header'],
  });
  assert.equal(Object.isFrozen(minimal), true);
  assert.equal(Object.isFrozen(minimal?.bearer_methods_supported), true);

  const full = normalizeProtectedResourceMetadata({
    resource: 'https://gw.example/operon',
    authorizationServers: ['https://auth.example', 'https://auth2.example/'],
    scopesSupported: ['read', 'orders:write'],
    resourceDocumentation: 'https://docs.example/operon',
  });
  assert.deepEqual(full, {
    resource: 'https://gw.example/operon',
    authorization_servers: ['https://auth.example', 'https://auth2.example/'],
    scopes_supported: ['read', 'orders:write'],
    bearer_methods_supported: ['header'],
    resource_documentation: 'https://docs.example/operon',
  });
  assert.equal(Object.isFrozen(full), true);
  assert.equal(Object.isFrozen(full?.authorization_servers), true);
  assert.equal(Object.isFrozen(full?.scopes_supported), true);

  const bad = [
    null, 'x', 5, [], {},
    { resource: 'not-a-url' },
    { resource: 'https://gw.example', extra: 1 },
    { resource: 'https://user:pw@gw.example' },
    { resource: 'https://gw.example', authorizationServers: [] },
    { resource: 'https://gw.example', authorizationServers: 'https://auth.example' },
    { resource: 'https://gw.example', authorizationServers: ['https://auth.example', 'https://auth.example'] },
    { resource: 'https://gw.example', authorizationServers: ['ftp://auth.example'] },
    {
      resource: 'https://gw.example',
      authorizationServers: Array.from({ length: 9 }, (_, i) => `https://a${i}.example`),
    },
    { resource: 'https://gw.example', scopesSupported: [] },
    { resource: 'https://gw.example', scopesSupported: ['read', 'read'] },
    { resource: 'https://gw.example', scopesSupported: ['bad scope'] },
    { resource: 'https://gw.example', resourceDocumentation: 'not-a-url' },
    { resource: 'https://gw.example', resourceDocumentation: `https://docs.example/${'x'.repeat(2040)}` },
  ];
  for (const input of bad) {
    assert.equal(normalizeProtectedResourceMetadata(input), null, JSON.stringify(input));
  }
});

test('bearer challenges render RFC 6750 parameters in a fixed order and refuse malformed input', () => {
  assert.equal(buildBearerChallenge({ realm: 'operon-gateway' }), 'Bearer realm="operon-gateway"');
  assert.equal(
    buildBearerChallenge({
      realm: 'operon-gateway', error: 'invalid_token', errorDescription: 'the gateway takes a session handle',
    }),
    'Bearer realm="operon-gateway", error="invalid_token", error_description="the gateway takes a session handle"',
  );
  assert.equal(
    buildBearerChallenge({
      realm: 'operon-cluster',
      error: 'insufficient_scope',
      scope: ['admin'],
      resourceMetadata: 'https://gw.example/.well-known/oauth-protected-resource',
    }),
    'Bearer realm="operon-cluster", error="insufficient_scope", scope="admin", '
      + 'resource_metadata="https://gw.example/.well-known/oauth-protected-resource"',
  );
  assert.equal(
    buildBearerChallenge({ realm: 'r', error: 'insufficient_scope', scope: ['read', 'write'] }),
    'Bearer realm="r", error="insufficient_scope", scope="read write"',
  );

  const invalid = [
    null, 'realm', 5, {},
    { realm: '' }, { realm: 5 }, { realm: 'a b' }, { realm: 'a"b' }, { realm: 'a\\b' }, { realm: 'x'.repeat(65) },
    { realm: 'r', error: 'nope' }, { realm: 'r', error: 5 },
    { realm: 'r', errorDescription: 5 }, { realm: 'r', errorDescription: '' }, { realm: 'r', errorDescription: 'a"b' },
    { realm: 'r', errorDescription: 'a\\b' }, { realm: 'r', errorDescription: 'x'.repeat(257) },
    { realm: 'r', error: 'invalid_token', scope: ['read'] },
    { realm: 'r', scope: ['read'] },
    { realm: 'r', error: 'insufficient_scope', scope: [] },
    { realm: 'r', error: 'insufficient_scope', scope: ['has space'] },
    { realm: 'r', resourceMetadata: 'not-a-url' },
    { realm: 'r', resourceMetadata: 'https://u:p@gw.example/w' },
    { realm: 'r', extra: 1 },
  ];
  for (const input of invalid) {
    assert.throws(() => buildBearerChallenge(input as never), TypeError, JSON.stringify(input));
  }
});
