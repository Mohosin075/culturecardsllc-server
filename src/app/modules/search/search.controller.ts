import { Request, Response } from 'express'
import { StatusCodes } from 'http-status-codes'
import catchAsync from '../../../shared/catchAsync'
import sendResponse from '../../../shared/sendResponse'
import { SearchService, SearchType } from './search.service'

const TYPES: SearchType[] = ['top', 'products', 'shows', 'sellers', 'categories']

const num = (v: unknown) => {
  if (v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

const search = catchAsync(async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').slice(0, 100)
  const type = (TYPES as string[]).includes(String(req.query.type))
    ? (req.query.type as SearchType)
    : 'top'
  const page = Math.max(1, Math.floor(num(req.query.page) ?? 1))
  const limit = Math.min(50, Math.max(1, Math.floor(num(req.query.limit) ?? 20)))
  const showStatus = ['live', 'upcoming', 'all'].includes(String(req.query.showStatus))
    ? (req.query.showStatus as 'live' | 'upcoming' | 'all')
    : 'all'

  const result = await SearchService.search({
    q,
    type,
    page,
    limit,
    category: req.query.category ? String(req.query.category) : undefined,
    minPrice: num(req.query.minPrice),
    maxPrice: num(req.query.maxPrice),
    sellerId: req.query.sellerId ? String(req.query.sellerId) : undefined,
    sort: req.query.sort ? String(req.query.sort) : undefined,
    showStatus,
    log: req.query.log === '1' || req.query.log === 'true',
    userId: (req.user as { userId?: string } | undefined)?.userId
      ? String((req.user as { userId?: string }).userId)
      : undefined,
  })

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Search results',
    meta: result.meta,
    data: result.data,
  })
})

const trending = catchAsync(async (_req: Request, res: Response) => {
  const result = await SearchService.trending()
  res.set('Cache-Control', 'public, max-age=120')
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Trending searches',
    data: result,
  })
})

export const SearchController = { search, trending }
