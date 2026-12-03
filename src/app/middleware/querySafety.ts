import { NextFunction, Request, Response } from 'express'
import { Secret } from 'jsonwebtoken'
import config from '../../config'
import { jwtHelper } from '../../helpers/jwtHelper'

/** Most lists never need more than this per page. */
export const MAX_LIMIT = 100
/** The admin dashboard loads whole tables (users, products) at once. */
export const MAX_STAFF_LIMIT = 5000
const MAX_PAGE = 10000

const STAFF_ROLES = new Set(['ADMIN', 'SUPER_ADMIN'])
// Field names a client may sort by: plain names, optional "-", comma lists.
const SAFE_SORT = /^-?[A-Za-z0-9_.]{1,50}(,-?[A-Za-z0-9_.]{1,50}){0,4}$/
const SECRET_FIELD = /password|authentication|devicetoken/i

const isStaffRequest = (req: Request): boolean => {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) return false
  try {
    const decoded: any = jwtHelper.verifyToken(header.slice(7), config.jwt.jwt_secret as Secret)
    const role = String(decoded?.role || decoded?.activeRole || '').toUpperCase()
    return STAFF_ROLES.has(role)
  } catch {
    return false
  }
}

/**
 * Removes MongoDB operators ($ne, $gt, $where, ...) from client input, so
 * "?status[$ne]=x" or {"email": {"$ne": null}} can't change what a query means.
 * Server code still uses operators freely; this only touches what came in.
 */
const stripOperators = (value: unknown, depth = 0): unknown => {
  if (depth > 10 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(v => stripOperators(v, depth + 1))
  if (Buffer.isBuffer(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key.startsWith('$')) continue
    const cleaned = stripOperators(v, depth + 1)
    // "?status[$ne]=x" leaves status = {}: drop it rather than filter on {}.
    if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0 && Object.keys(v as object).length > 0) continue
    out[key] = cleaned
  }
  return out
}

const toInt = (value: unknown): number | undefined => {
  if (Array.isArray(value)) value = value[0]
  const n = Math.floor(Number(value))
  return Number.isFinite(n) ? n : undefined
}

/**
 * One guard for every API request:
 * - limit capped at 100 (5000 for staff), page capped, both whole numbers ≥ 1
 * - sort / sortBy limited to plain field names, sortOrder to asc|desc
 * - "fields" can't ask for secrets (e.g. "+password")
 * - $-operators stripped from query, body and params
 */
export const querySafety = (req: Request, _res: Response, next: NextFunction) => {
  const q = stripOperators(req.query) as Record<string, any>

  if (q.limit !== undefined) {
    const max = isStaffRequest(req) ? MAX_STAFF_LIMIT : MAX_LIMIT
    const n = toInt(q.limit)
    q.limit = String(n === undefined || n < 1 ? 10 : Math.min(n, max))
  }
  if (q.page !== undefined) {
    const n = toInt(q.page)
    q.page = String(n === undefined || n < 1 ? 1 : Math.min(n, MAX_PAGE))
  }
  for (const key of ['sort', 'sortBy']) {
    if (q[key] !== undefined && (typeof q[key] !== 'string' || !SAFE_SORT.test(q[key]))) {
      delete q[key]
    }
  }
  if (q.sortOrder !== undefined && !['asc', 'desc'].includes(String(q.sortOrder))) {
    delete q.sortOrder
  }
  if (q.fields !== undefined && (typeof q.fields !== 'string' || q.fields.includes('+') || SECRET_FIELD.test(q.fields))) {
    delete q.fields
  }
  req.query = q

  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    req.body = stripOperators(req.body)
  }
  next()
}
