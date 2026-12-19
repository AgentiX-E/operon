// The subject an action runs as.
//
// Two identities, never one: the agent has its own id and the user it acts for
// travels beside it. Building a fresh object from named fields also means a
// credential stored on the session record has no path into the request even if
// one is added to the record later.

export function subjectFromSession(session, { agentId = 'operon-agent' } = {}) {
  if (!session || !session.sub) {
    return { type: 'anonymous', id: 'anonymous', roles: ['anonymous'], attrs: {}, actingFor: [] };
  }
  const actingFor = [];
  if (session.actingFor) actingFor.push(...[].concat(session.actingFor));
  return {
    type: 'user',
    id: session.sub,
    roles: [...new Set(['authenticated', ...(session.roles || [])])].sort(),
    attrs: {
      tenant: session.tenant ?? null,
      email: session.email ?? null,
      department: session.department ?? null,
    },
    actingFor,
    agent: { id: agentId, roles: ['agent'], actingFor: [session.sub] },
  };
}
