import { Request, Response } from 'express'

/**
 * What the mobile app compares its own version against (GET /public/app-version).
 *
 * - latestVersion: the newest version in the store. An older app shows
 *   "New version available" once per version. On iOS the app also reads the
 *   App Store directly, so the iOS value here can stay empty.
 * - minVersion: anything older must update before it can be used. Leave empty
 *   unless a released version is broken.
 *
 * Each value can be set without a code change with the env vars below
 * (restart the server after changing them).
 */
const DEFAULTS = {
  ios: { latestVersion: '', minVersion: '' },
  android: { latestVersion: '', minVersion: '' },
}

const pick = (env: string | undefined, fallback: string) =>
  (env ?? '').trim() || fallback

export const getAppVersion = (_req: Request, res: Response) => {
  res.set('Cache-Control', 'public, max-age=300')
  res.status(200).json({
    success: true,
    message: 'App versions',
    data: {
      ios: {
        latestVersion: pick(process.env.APP_IOS_LATEST_VERSION, DEFAULTS.ios.latestVersion),
        minVersion: pick(process.env.APP_IOS_MIN_VERSION, DEFAULTS.ios.minVersion),
      },
      android: {
        latestVersion: pick(process.env.APP_ANDROID_LATEST_VERSION, DEFAULTS.android.latestVersion),
        minVersion: pick(process.env.APP_ANDROID_MIN_VERSION, DEFAULTS.android.minVersion),
      },
    },
  })
}
