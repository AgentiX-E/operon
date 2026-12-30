// @agentix-e/operon-runtime/browser -- the browser-safe product entry.
//
// Only the browser-safe engines are reachable from here: the compiled semantic
// kernel (oak core, without the Node HTTP adapter) and the agent kernel. This
// module graph must stay free of Node builtins and must never import the
// server-side engines (skills, workflow, sandbox, gateway); the import gate
// walks this entry and enforces both.

export * as oak from './oak/index.js';
export * as agent from './agent/index.js';
export * as observability from './observability/index.js';
