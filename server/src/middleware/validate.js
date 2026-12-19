import { badRequest } from '../lib/errors.js';

/** validate({ body, query, params }) — zod schemas; replaces req.* with parsed (stripped) values. */
export const validate = (schemas) => (req, _res, next) => {
  for (const part of ['params', 'query', 'body']) {
    if (!schemas[part]) continue;
    const r = schemas[part].safeParse(req[part]);
    if (!r.success) return next(badRequest(`Invalid ${part}`, r.error.flatten()));
    req[part === 'query' ? 'validQuery' : part] = r.data;
  }
  next();
};
