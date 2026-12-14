import { Request, Response } from 'express'
import { StatusCodes } from 'http-status-codes'
import catchAsync from '../../../shared/catchAsync'
import sendResponse from '../../../shared/sendResponse'
import { HomeContentServices } from './homeContent.service'

const get = catchAsync(async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'public, max-age=60')
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Home page content',
    data: await HomeContentServices.getHomeContent(),
  })
})

const save = catchAsync(async (req: Request, res: Response) => {
  const user: any = (req as any).user
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Home page saved',
    data: await HomeContentServices.saveHomeContent(req.body, String(user?.userId ?? user?.authId ?? "")),
  })
})

const reset = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Home page reset to the default',
    data: await HomeContentServices.resetHomeContent(),
  })
})

export const HomeContentController = { get, save, reset }
