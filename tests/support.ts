/**
 * Runs the payment services against a throwaway MongoDB and a pretend Stripe.
 * Nothing here can reach the real Stripe: every method used is replaced, and
 * the key is a dummy.
 *
 * Needs a `mongod` program: on PATH, or named by MONGOD_BIN.
 */
import { ChildProcess, spawn } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

// Set before anything loads the config, so a real .env can never win.
Object.assign(process.env, {
  NODE_ENV: 'test',
  STRIPE_API_SECRET: 'sk_test_fake',
  STRIPE_CHARGE_MODEL: 'separate_transfers',
  STRIPE_STATEMENT_SUFFIX: 'MARKETPLACE',
  DATABASE_URL: 'mongodb://127.0.0.1:1/never-used',
  JWT_SECRET: 'test',
  JWT_REFRESH_SECRET: 'test',
})

// Some modules import the running server for its socket; loading it for real
// would start listening.
const serverPath = require.resolve('../src/server')
const socket: any = new Proxy(() => socket, { get: (_t, key) => (key === 'then' ? undefined : socket) })
require.cache[serverPath] = {
  id: serverPath,
  filename: serverPath,
  loaded: true,
  exports: { io: socket, onlineUsers: new Map(), default: {} },
} as any

// Push notifications need a Firebase key, and tests must not send any.
const pushPath = require.resolve('../src/helpers/pushnotificationHelper')
require.cache[pushPath] = {
  id: pushPath,
  filename: pushPath,
  loaded: true,
  exports: { sendPushNotification: async () => undefined },
} as any

// No test here hashes a password, so the native module need not be built.
const bcryptPath = require.resolve('bcrypt')
require.cache[bcryptPath] = { id: bcryptPath, filename: bcryptPath, loaded: true, exports: {} } as any

import mongoose, { Types } from 'mongoose'
import Stripe from 'stripe'
import stripe from '../src/config/stripe'

// ── Database ────────────────────────────────────────────────────────────────

let mongod: ChildProcess | undefined
let dbPath: string | undefined

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

export const startDatabase = async (): Promise<void> => {
  dbPath = mkdtempSync(join(tmpdir(), 'areis-test-'))
  const port = await freePort()
  mongod = spawn(
    process.env.MONGOD_BIN || 'mongod',
    // A one-member replica set, because some payment code needs transactions.
    ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet', '--replSet', 'rs0'],
    { stdio: 'ignore' },
  )
  await new Promise<void>((resolve, reject) => {
    mongod!.once('spawn', resolve)
    mongod!.once('error', reject)
  })
  const setup = await mongoose
    .createConnection(`mongodb://127.0.0.1:${port}/admin?directConnection=true`)
    .asPromise()
  await setup.db!.admin().command({
    replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${port}` }] },
  })
  await setup.close()
  await mongoose.connect(`mongodb://127.0.0.1:${port}/areis_test?replicaSet=rs0`, {
    serverSelectionTimeoutMS: 30000,
  })
  // Index builds lock collections, which would make transactions fail.
  await Promise.allSettled(mongoose.modelNames().map(name => mongoose.model(name).init()))
}

export const stopDatabase = async (): Promise<void> => {
  await mongoose.disconnect()
  if (mongod) {
    const gone = new Promise(resolve => mongod!.once('exit', resolve))
    mongod.kill()
    await gone
  }
  if (dbPath) rmSync(dbPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

// ── Stripe ──────────────────────────────────────────────────────────────────

type Call = { params: any; options?: any }

/** What the pretend Stripe holds, and every write it was asked for. */
export const fake = {
  intents: new Map<string, any>(),
  charges: new Map<string, any>(),
  transfers: [] as any[],
  refunds: [] as any[],
  calls: { transfer: [] as Call[], reversal: [] as Call[], refund: [] as Call[], intent: [] as Call[], session: [] as Call[] },
  /** The card every customer has saved, if any. */
  savedCard: undefined as string | undefined,
  /** Thrown once by the named call, before it does anything. */
  failNext: {} as Record<string, Error | undefined>,
  /** Thrown once by the named call, after it did its work. */
  loseReplyOf: {} as Record<string, boolean>,
}

const answered = new Map<string, any>()
let counter = 0
const nextId = (prefix: string) => `${prefix}_${++counter}`

export const refusal = (message: string) =>
  new Stripe.errors.StripeInvalidRequestError({ message, type: 'invalid_request_error' } as any)
export const outage = () =>
  new Stripe.errors.StripeConnectionError({ message: 'connection lost' } as any)

/** Runs a write once per idempotency key, the way Stripe does. */
const write = (name: string, params: any, options: any, work: () => any) => {
  const failure = fake.failNext[name]
  if (failure) {
    delete fake.failNext[name]
    throw failure
  }
  const key = options?.idempotencyKey
  if (key && answered.has(key)) {
    const before = answered.get(key)
    if (before.params !== JSON.stringify(params)) throw new Error(`Key ${key} reused with other params`)
    return before.result
  }
  const result = work()
  if (key) answered.set(key, { params: JSON.stringify(params), result })
  if (fake.loseReplyOf[name]) {
    delete fake.loseReplyOf[name]
    throw outage()
  }
  return result
}

const api = stripe as any
api.paymentIntents.retrieve = async (id: string, a?: any, b?: any) => {
  const account = b?.stripeAccount || a?.stripeAccount
  const intent = fake.intents.get(id)
  if (!intent || intent.account !== account) throw refusal(`No such payment_intent: ${id}`)
  return intent
}
api.paymentIntents.create = async (params: any, options: any) =>
  write('intent', params, options, () => {
    fake.calls.intent.push({ params, options })
    const intent = {
      ...params,
      id: nextId('pi'),
      client_secret: 'secret',
      account: options?.stripeAccount,
      status: params.confirm ? 'succeeded' : 'requires_payment_method',
    }
    fake.intents.set(intent.id, intent)
    if (params.confirm) pay(intent.id)
    return intent
  })
api.charges.retrieve = async (id: string) => {
  const charge = fake.charges.get(id)
  if (!charge) throw refusal(`No such charge: ${id}`)
  return { ...charge }
}
api.transfers.create = async (params: any, options: any) =>
  write('transfer', params, options, () => {
    fake.calls.transfer.push({ params, options })
    const transfer = { ...params, id: nextId('tr'), amount_reversed: 0 }
    fake.transfers.push(transfer)
    return transfer
  })
api.transfers.list = async ({ transfer_group }: any) => ({
  data: fake.transfers.filter(t => t.transfer_group === transfer_group),
})
api.transfers.createReversal = async (id: string, params: any, options: any) =>
  write('reversal', { id, ...params }, options, () => {
    fake.calls.reversal.push({ params: { id, ...params }, options })
    const transfer = fake.transfers.find(t => t.id === id)
    if (transfer.amount_reversed + params.amount > transfer.amount) throw refusal('Too much reversed')
    transfer.amount_reversed += params.amount
    return { id: nextId('trr'), amount: params.amount }
  })
api.refunds.create = async (params: any, options: any) =>
  write('refund', params, options, () => {
    fake.calls.refund.push({ params, options })
    const charge = params.charge ? fake.charges.get(params.charge) : undefined
    if (charge) {
      if (charge.amount_refunded + params.amount > charge.amount) throw refusal('Refund is over the charge')
      charge.amount_refunded += params.amount
    }
    const refund = { id: nextId('re'), status: 'succeeded', ...params }
    fake.refunds.push(refund)
    return refund
  })
api.paymentIntents.update = async (id: string, params: any) =>
  Object.assign(fake.intents.get(id), params)
api.checkout.sessions.create = async (params: any, options: any) => {
  fake.calls.session.push({ params, options })
  return { id: nextId('cs'), url: 'https://checkout.test' }
}
api.checkout.sessions.expire = async () => ({})
api.paymentMethods.list = async () => ({ data: fake.savedCard ? [{ id: fake.savedCard }] : [] })
api.ephemeralKeys.create = async () => ({ secret: 'ek' })
api.customers.create = async () => ({ id: nextId('cus') })
api.customers.retrieve = async (id: string) => ({ id })
api.accounts.retrieve = async (id: string) => ({ id, charges_enabled: true, payouts_enabled: true })

/** The buyer pays an intent. Stripe's fee is 2.9% + 30c. */
export const pay = (intentId: string, fee?: number): any => {
  const intent = fake.intents.get(intentId)
  const charge = {
    id: nextId('ch'),
    amount: intent.amount,
    amount_refunded: 0,
    transfer_group: intent.transfer_group,
    balance_transaction: { fee: fee ?? Math.round(intent.amount * 0.029 + 30) },
  }
  fake.charges.set(charge.id, charge)
  Object.assign(intent, {
    status: 'succeeded',
    amount_received: intent.amount,
    latest_charge: charge.id,
  })
  return charge
}

export const resetStripe = (): void => {
  fake.intents.clear()
  fake.charges.clear()
  fake.transfers.length = 0
  fake.refunds.length = 0
  for (const list of Object.values(fake.calls)) list.length = 0
  fake.savedCard = undefined
  fake.failNext = {}
  fake.loseReplyOf = {}
  answered.clear()
}

export const newId = () => new Types.ObjectId()
