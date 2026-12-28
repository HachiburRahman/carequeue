import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError, forbidden } from './errors.js';

export type Role = 'PATIENT' | 'DOCTOR' | 'RECEPTIONIST' | 'LAB_TECH' | 'PATHOLOGIST' | 'ADMIN';

export type Actor = {
  id: string;
  role: Role;
  name: string;
  branchId: number | null;
  patientId: string | null;
  doctorId: string | null;
};

declare module 'express-serve-static-core' {
  interface Request {
    actor?: Actor;
  }
}

type Schema = z.ZodType | undefined;
type Infer<S> = S extends z.ZodType ? z.output<S> : undefined;

export type RouteDef<P extends Schema, Q extends Schema, B extends Schema> = {
  method: 'get' | 'post';
  path: string;
  summary: string;
  tag: string;
  /** Who may call it. Every route must say; 'public' is an explicit choice. */
  roles: Role[] | 'public' | 'any';
  params?: P;
  query?: Q;
  body?: B;
  idempotent?: boolean;
  handler: (ctx: {
    actor: Actor;
    params: Infer<P>;
    query: Infer<Q>;
    body: Infer<B>;
    idempotencyKey: string | undefined;
    req: Request;
    res: Response;
  }) => Promise<unknown>;
};

export const router = Router();
const registry: RouteDef<any, any, any>[] = [];

/** Declares an endpoint once: authorisation, validation and API docs come from the same object. */
export function route<
  P extends Schema = undefined,
  Q extends Schema = undefined,
  B extends Schema = undefined,
>(def: RouteDef<P, Q, B>) {
  registry.push(def);
  router[def.method](def.path, async (req, res) => {
    if (def.roles !== 'public') {
      if (!req.actor) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in.');
      if (def.roles !== 'any' && !def.roles.includes(req.actor.role)) throw forbidden();
    }
    const result = await def.handler({
      actor: req.actor!,
      params: def.params?.parse(req.params) as Infer<P>,
      query: def.query?.parse(req.query) as Infer<Q>,
      body: def.body?.parse(req.body) as Infer<B>,
      idempotencyKey: req.get('Idempotency-Key')?.slice(0, 100),
      req,
      res,
    });
    if (!res.headersSent) res.json(result ?? { ok: true });
  });
}

export function openApiDocument() {
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });
  const parameters = (s: z.ZodType | undefined, where: 'path' | 'query') => {
    if (!s) return [];
    const json = schema(s) as { properties?: Record<string, object>; required?: string[] };
    return Object.entries(json.properties ?? {}).map(([name, value]) => ({
      name,
      in: where,
      required: where === 'path' || (json.required ?? []).includes(name),
      schema: value,
    }));
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of registry) {
    const path = `/api${r.path.replace(/:(\w+)/g, '{$1}')}`;
    const roles = Array.isArray(r.roles) ? r.roles.join(', ') : r.roles;
    (paths[path] ??= {})[r.method] = {
      tags: [r.tag],
      summary: r.summary,
      description: `Access: ${roles}`,
      security: r.roles === 'public' ? [] : [{ cookie: [] }],
      parameters: [
        ...parameters(r.params, 'path'),
        ...parameters(r.query, 'query'),
        ...(r.idempotent
          ? [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } }]
          : []),
      ],
      ...(r.body && {
        requestBody: { required: true, content: { 'application/json': { schema: schema(r.body) } } },
      }),
      responses: {
        200: { description: 'Success' },
        400: { description: 'Validation error' },
        401: { description: 'Not signed in' },
        403: { description: 'Not permitted' },
        404: { description: 'Not found' },
        409: { description: 'Conflict with the current state' },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'CareQueue API',
      version: '1.0.0',
      description: 'Errors are returned as { error: { code, message, details? } }. Money is in paisa.',
    },
    components: { securitySchemes: { cookie: { type: 'apiKey', in: 'cookie', name: 'sid' } } },
    paths,
  };
}
