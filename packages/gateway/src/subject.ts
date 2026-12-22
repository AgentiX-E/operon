// The subject an action runs as.
//
// Two identities, never one: the agent has its own id and the user it acts for
// travels beside it. Building a fresh object from named fields also means a
// credential stored on the session record has no path into the request even if
// one is added to the record later.

export interface Subject {
  type: 'anonymous' | 'user';
  id: string;
  roles: string[];
  attrs: Record<string, unknown>;
  actingFor: unknown[];
  agent?: {
    id: string;
    roles: string[];
    actingFor: string[];
  };
}

export function subjectFromSession(session: unknown, options: { agentId?: string } = {}): Subject {
  const { agentId = 'operon-agent' } = options;
  if (!session || typeof session !== 'object' || !('sub' in session) || !session.sub) {
    return { type: 'anonymous', id: 'anonymous', roles: ['anonymous'], attrs: {}, actingFor: [] };
  }
  const record = session as Record<string, unknown>;
  const actingFor: unknown[] = [];
  if (record.actingFor) {
    const raw = record.actingFor;
    actingFor.push(...(Array.isArray(raw) ? raw : [raw]));
  }
  const providedRoles = (record.roles as Iterable<string> | undefined) || [];
  const sub = record.sub as string;
  return {
    type: 'user',
    id: sub,
    roles: [...new Set<string>(['authenticated', ...providedRoles])].sort(),
    attrs: {
      tenant: record.tenant ?? null,
      email: record.email ?? null,
      department: record.department ?? null,
    },
    actingFor,
    agent: { id: agentId, roles: ['agent'], actingFor: [sub] },
  };
}
