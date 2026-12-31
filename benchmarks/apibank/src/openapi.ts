// OpenAPI projection of the API-Bank slice catalogue.
//
// The slice exposes its operations to the product's API-skill pipeline by
// projecting the pinned metadata snapshot onto one OpenAPI 3.0 document:
// every API becomes one POST operation whose request body mirrors the
// upstream `input_parameters`. `ingestApiSkill` then produces the operation
// catalogue the agent tool definitions are derived from.

import type { ApiBankCatalog } from './types.js';

/** Map an upstream Python parameter type onto a JSON Schema type. */
export function apiBankSchemaType(pythonType: string): string {
  switch (pythonType) {
    case 'int':
      return 'integer';
    case 'float':
      return 'number';
    case 'bool':
      return 'boolean';
    case 'list':
    case 'list(str)':
      return 'array';
    default:
      return 'string';
  }
}

/** Build the OpenAPI document for one API-Bank slice catalogue. */
export function buildApiBankOpenApi(catalog: ApiBankCatalog): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (const api of catalog.apis) {
    const properties: Record<string, unknown> = {};
    for (const [name, parameter] of Object.entries(api.inputParameters)) {
      properties[name] = {
        type: apiBankSchemaType(parameter.type),
        description: parameter.description,
      };
    }
    const required = Object.keys(api.inputParameters);
    paths[`/api/${api.name}`] = {
      post: {
        operationId: api.name,
        summary: api.description,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties,
                additionalProperties: false,
                ...(required.length > 0 ? { required } : {}),
              },
            },
          },
        },
        responses: {
          200: {
            description: 'ok',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: { title: 'API-Bank personal assistant slice', version: '1.0.0' },
    servers: [{ url: 'https://apibank.local' }],
    paths,
  };
}
