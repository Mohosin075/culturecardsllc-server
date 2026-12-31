import colors from 'colors'
import mongoose from 'mongoose'
import { Server as SocketServer } from 'socket.io'
import { createClient } from 'redis'
import { createAdapter } from '@socket.io/redis-adapter'
import app from './app'
import config from './config'
import { stripeKeyProblem } from './config/stripe'
import os from 'os'

import { UserServices } from './app/modules/user/user.service'
import { User } from './app/modules/user/user.model'
import { socketHelper } from './helpers/socketHelper'
import { seedSubscriptionPlans } from './app/modules/subscription/subscription.seed'
import { seedAreisCategories } from './app/modules/category/category.seed'
import { repairFavouriteIndexes } from './app/modules/favourite/favourite.model'
import { logger, errorLogger } from './shared/logger'
import { startTradeExpiryCron } from './task/tradeExpiryCron'
import { startOrderAutoDeliverCron } from './task/orderAutoDeliverCron'
import { startOrderShipDeadlineCron } from './task/orderShipDeadlineCron'
import { startSellerPayoutCron } from './task/sellerPayoutCron'
import { startAuctionCloseSweeper } from './task/auctionCloseSweeper'
import { startStaleStreamSweeper } from './task/staleStreamSweeper'
import { initShowReminderScheduler } from './helpers/showReminderScheduler'
import { startDataRetentionCron } from './task/dataRetentionCron'

// Uncaught exceptions
process.on('uncaughtException', error => {
  errorLogger.error('🔥 UncaughtException Detected:', error)
  process.exit(1)
})

export const onlineUsers = new Map()
let server: any

export let io: SocketServer

async function main() {
  try {
    await mongoose.connect(config.database_url as string, {
      maxPoolSize: 50,
      minPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    })
    logger.info(colors.green('🚀 Database connected successfully'))

    const port =
      typeof config.port === 'number' ? config.port : Number(config.port)

    server = app.listen(port, '0.0.0.0', () => {
      logger.info(colors.yellow(`♻️  Server is running on:`))
      logger.info(colors.cyan(`   - Local:    http://localhost:${port}`))

      const interfaces = os.networkInterfaces()
      for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]!) {
          if (iface.family === 'IPv4' && !iface.internal) {
            logger.info(
              colors.cyan(`   - Network:  http://${iface.address}:${port}`),
            )
          }
        }
      }

      if (config.ip_address) {
        logger.info(
          colors.green(
            `   - Requested IP: http://${config.ip_address}:${port}`,
          ),
        )
      }
    })

    // Determine allowed CORS origins for Socket.IO
    const socketCorsOrigin =
      config.cors_origins.length > 0 ? config.cors_origins : '*'

    // Socket.IO setup
    io = new SocketServer(server, {
      // A dead phone connection is noticed in about 25 seconds, not 85, so the
      // app can reconnect while the show is still going.
      pingInterval: 10000,
      pingTimeout: 15000,
      cors: {
        origin: socketCorsOrigin,
        credentials: true,
      },
    })

    // Redis Adapter — enabled only when REDIS_URL is configured
    if (config.redis_url) {
      try {
        const pubClient = createClient({ url: config.redis_url })
        const subClient = pubClient.duplicate()

        pubClient.on('error', err =>
          errorLogger.error('Redis pubClient error:', err),
        )
        subClient.on('error', err =>
          errorLogger.error('Redis subClient error:', err),
        )

        await Promise.all([pubClient.connect(), subClient.connect()])
        io.adapter(createAdapter(pubClient, subClient))
        logger.info(
          colors.green(
            '🔴 Redis adapter connected — Socket.IO is horizontally scalable',
          ),
        )
      } catch (redisError) {
        errorLogger.error(
          colors.red('⚠️  Redis connection failed, falling back to in-memory adapter:'),
          redisError,
        )
      }
    } else {
      logger.info(
        colors.yellow(
          '⚠️  REDIS_URL not set — using in-memory Socket.IO adapter (single instance only)',
        ),
      )
    }

    const keyProblem = stripeKeyProblem()
    if (keyProblem) errorLogger.error(colors.red(`⚠️  ${keyProblem}`))

    // Create admin user
    await UserServices.createAdmin()

    // Seed subscription plans
    await seedSubscriptionPlans()

    // Ensure the 16 AREIS marketplace categories exist
    await seedAreisCategories().catch(err => errorLogger.error('Category seed failed:', err))

    // Let users save more than one product (fixes an old index; runs once)
    await repairFavouriteIndexes()
      .then(fixed => fixed && logger.info('Favourite indexes repaired'))
      .catch(err => errorLogger.error('Favourite index repair failed:', err))

    // Remove legacy hardcoded default stock profile photo from existing users
    await User.updateMany(
      { profile: { $regex: '1767048629458-l94gk7', $options: 'i' } },
      { $set: { profile: '' } },
    ).catch(err => errorLogger.error('Legacy default avatar cleanup failed:', err))

    // Socket helper
    socketHelper.socket(io);
    (global as any).io = io

    // Start background cron jobs & schedulers
    startTradeExpiryCron()
    startOrderAutoDeliverCron()
    startOrderShipDeadlineCron()
    startSellerPayoutCron()
    startAuctionCloseSweeper()
    startStaleStreamSweeper()
    initShowReminderScheduler()
    startDataRetentionCron()

    logger.info(colors.green('🍁 Socket.IO initialized successfully'))
  } catch (error) {
    errorLogger.error(
      colors.red('🤢 Failed to start the server or connect to DB'),
      error,
    )
  }

  // Handle unhandled promise rejections
  process.on('unhandledRejection', error => {
    if (server) {
      server.close(() => {
        errorLogger.error('🔥 UnhandledRejection Detected:', error)
        process.exit(1)
      })
    } else {
      errorLogger.error('🔥 UnhandledRejection Detected:', error)
      process.exit(1)
    }
  })
}

// Start main (only when not running test scripts)
if (process.env.NODE_ENV !== 'test') {
  main()
}

// Graceful shutdown on SIGTERM
process.on('SIGTERM', async () => {
  logger.info('👋 SIGTERM received, shutting down server...')
  if (server) {
    server.close()
  }
})
