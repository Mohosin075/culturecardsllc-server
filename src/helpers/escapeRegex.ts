/**
 * Makes user text safe to put inside a MongoDB $regex: it then matches the
 * text literally. Without this, input like "(a+)+$" can hang the database
 * (ReDoS) and "." or "*" match far more than the user typed.
 */
export const escapeRegex = (value: unknown): string =>
  String(value ?? '')
    .slice(0, 100)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
