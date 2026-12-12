import { StatusCodes } from 'http-status-codes'
import { JwtPayload } from 'jsonwebtoken'
import ApiError from '../../../errors/ApiError'
import { User } from '../user/user.model'
import { SellerApplication } from '../seller/seller.model'
import { StripeConnectService } from '../seller/stripeConnect.service'
import { TradeSettlement } from './tradeSettlement.model'
import { TradeOffer } from './trade.model'

/**
 * Where a trader's cash from a trade is paid out (client feedback #1).
 *
 * A seller already has a Stripe account through their seller application.
 * Anyone else who receives cash in a trade gets their own Express account on
 * the user record, set up from the app when the trade asks for it. Until it
 * can take payouts, their money waits as a "manual" payout that the admin
 * dashboard lists, and it is sent automatically once setup finishes.
 */

const round2 = (n: number) => Math.round(n * 100) / 100

/** The account a payout can go to right now, or null. */
export const payoutAccountFor = async (userId: string): Promise<string | null> => {
  const application = await SellerApplication.findOne({ userId }).select('stripe')
  if (application?.stripe?.accountId && application.stripe.payoutsEnabled) {
    return application.stripe.accountId
  }
  const user = await User.findById(userId).select('stripeConnectedAccountId isStripeConnected')
  if (user?.stripeConnectedAccountId && user.isStripeConnected) {
    return user.stripeConnectedAccountId
  }
  return null
}

/** Refreshes the user's own (non-seller) account state from Stripe. */
const syncUserAccount = async (userId: string): Promise<void> => {
  const user = await User.findById(userId).select('stripeConnectedAccountId isStripeConnected')
  const accountId = user?.stripeConnectedAccountId
  if (!accountId) return
  // A seller's account is kept in step by the seller module.
  if (await SellerApplication.exists({ 'stripe.accountId': accountId })) return
  const account = await StripeConnectService.retrieveAccountIfExists(accountId)
  if (!account) {
    await User.updateOne(
      { _id: userId },
      { $unset: { stripeConnectedAccountId: '' }, $set: { isStripeConnected: false } },
    )
    return
  }
  const state = StripeConnectService.mapAccountToState(account)
  await User.updateOne(
    { _id: userId },
    { $set: { isStripeConnected: Boolean(state.payoutsEnabled) } },
  )
}

/** Trade cash owed to this user that is waiting on payout setup. */
const waitingFor = async (userId: string) => {
  const settlements = await TradeSettlement.find({
    'parties.userId': userId,
    'parties.payoutStatus': 'manual',
  }).lean()
  const owed: { tradeOfferId: string; amount: number }[] = []
  for (const s of settlements as any[]) {
    for (const payer of s.parties) {
      if (payer.payoutStatus !== 'manual' || !(payer.cashNet > 0)) continue
      const recipient = s.parties.find((p: any) => p.role !== payer.role)
      if (String(recipient?.userId) !== String(userId)) continue
      owed.push({ tradeOfferId: String(s.tradeOfferId), amount: round2(payer.cashNet) })
    }
  }
  return owed
}

/** Sends every waiting payout for this user, now that they can be paid. */
export const retryWaitingPayouts = async (userId: string): Promise<number> => {
  if (!(await payoutAccountFor(userId))) return 0
  const owed = await waitingFor(userId)
  // Imported lazily: the settlement module imports this one.
  const { TradeSettlementServices } = await import('./tradeSettlement.service')
  for (const { tradeOfferId } of owed) {
    await TradeSettlementServices.payOutCash(tradeOfferId, { retryManual: true })
  }
  return owed.length
}

export type ITradePayoutState = {
  /** Payouts can be sent to this user. */
  ready: boolean
  /** Stripe setup was started but is not finished. */
  started: boolean
  /** Trade cash waiting for this user, in dollars. */
  waitingAmount: number
  waitingTrades: number
  /** For the trade asked about: the cash this user will receive, if any. */
  tradeCashIn: number
}

/** Cash the other side adds to this trade for this user, in dollars. */
const cashComingIn = async (tradeId: string | undefined, userId: string): Promise<number> => {
  if (!tradeId) return 0
  const offer: any = await TradeOffer.findById(tradeId).select('senderId receiverId cashSupplement').lean()
  if (!offer) return 0
  const cash = Number(offer.cashSupplement || 0)
  const iAmSender = String(offer.senderId) === String(userId)
  const iAmReceiver = String(offer.receiverId) === String(userId)
  if (cash > 0 && iAmReceiver) return round2(cash)
  if (cash < 0 && iAmSender) return round2(-cash)
  return 0
}

const getMyPayoutState = async (
  user: JwtPayload,
  tradeId?: string,
): Promise<ITradePayoutState> => {
  await syncUserAccount(user.userId)
  const ready = Boolean(await payoutAccountFor(user.userId))
  if (ready) await retryWaitingPayouts(user.userId)
  const owed = await waitingFor(user.userId)
  const me = await User.findById(user.userId).select('stripeConnectedAccountId')
  return {
    ready,
    started: Boolean(me?.stripeConnectedAccountId),
    waitingAmount: round2(owed.reduce((sum, o) => sum + o.amount, 0)),
    waitingTrades: owed.length,
    tradeCashIn: await cashComingIn(tradeId, user.userId),
  }
}

/** Stripe's hosted form for bank details and identity. */
const getMyPayoutSetupLink = async (user: JwtPayload): Promise<{ url: string }> => {
  // Sellers set up payouts through their seller application.
  const application = await SellerApplication.findOne({ userId: user.userId }).select('stripe')
  if (application?.stripe?.accountId) {
    const url = await StripeConnectService.createOnboardingLink(application.stripe.accountId)
    return { url }
  }

  const me = await User.findById(user.userId).select('email stripeConnectedAccountId')
  if (!me) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found.')

  let accountId = me.stripeConnectedAccountId
  if (accountId && !(await StripeConnectService.retrieveAccountIfExists(accountId))) {
    accountId = undefined
  }
  if (!accountId) {
    const account = await StripeConnectService.createConnectedAccount({
      userId: user.userId,
      email: me.email,
    })
    accountId = account.id
    await User.updateOne(
      { _id: user.userId },
      { $set: { stripeConnectedAccountId: accountId, isStripeConnected: false } },
    )
  }
  const url = await StripeConnectService.createOnboardingLink(accountId)
  return { url }
}

/** `account.updated` webhook: a trader finished (or changed) Stripe setup. */
const syncByAccountId = async (accountId: string): Promise<void> => {
  const user = await User.findOne({ stripeConnectedAccountId: accountId }).select('_id')
  if (user) {
    await syncUserAccount(String(user._id))
    await retryWaitingPayouts(String(user._id))
    return
  }
  // A seller's account: their seller sync already ran; just send what waits.
  const application = await SellerApplication.findOne({ 'stripe.accountId': accountId }).select('userId')
  if (application) await retryWaitingPayouts(String(application.userId))
}

// ── Admin ───────────────────────────────────────────────────────────────────

const listWaitingPayouts = async () => {
  const settlements = await TradeSettlement.find({ 'parties.payoutStatus': 'manual' })
    .sort({ updatedAt: -1 })
    .lean()
  const rows: any[] = []
  for (const s of settlements as any[]) {
    for (const payer of s.parties) {
      if (payer.payoutStatus !== 'manual' || !(payer.cashNet > 0)) continue
      const recipient = s.parties.find((p: any) => p.role !== payer.role)
      if (!recipient) continue
      const [user, offer] = await Promise.all([
        User.findById(recipient.userId).select('name fullName email').lean(),
        TradeOffer.findById(s.tradeOfferId).select('tradeCode stage').lean(),
      ])
      rows.push({
        tradeOfferId: String(s.tradeOfferId),
        tradeCode: (offer as any)?.tradeCode,
        stage: (offer as any)?.stage,
        amount: round2(payer.cashNet),
        recipient: {
          userId: String(recipient.userId),
          name: (user as any)?.fullName || (user as any)?.name || 'Unknown',
          email: (user as any)?.email,
          payoutReady: Boolean(await payoutAccountFor(String(recipient.userId))),
        },
        updatedAt: s.updatedAt,
      })
    }
  }
  return rows
}

const retryPayout = async (tradeOfferId: string) => {
  const { TradeSettlementServices } = await import('./tradeSettlement.service')
  await TradeSettlementServices.payOutCash(tradeOfferId, { retryManual: true })
  return listWaitingPayouts()
}

/** The admin paid the trader outside Stripe (bank transfer, check). */
const markPaidOutside = async (tradeOfferId: string, adminId: string, note?: string) => {
  const settlement = await TradeSettlement.findOne({ tradeOfferId })
  if (!settlement) throw new ApiError(StatusCodes.NOT_FOUND, 'Trade settlement not found.')
  let changed = 0
  for (const payer of settlement.parties as any[]) {
    if (payer.payoutStatus !== 'manual') continue
    payer.payoutStatus = 'paid'
    payer.payoutTransferId = `manual:${adminId}${note ? `:${note.slice(0, 80)}` : ''}`
    changed++
  }
  if (!changed) throw new ApiError(StatusCodes.BAD_REQUEST, 'Nothing is waiting to be paid on this trade.')
  settlement.markModified('parties')
  await settlement.save()
  return listWaitingPayouts()
}

export const TradePayoutServices = {
  payoutAccountFor,
  retryWaitingPayouts,
  getMyPayoutState,
  getMyPayoutSetupLink,
  syncByAccountId,
  listWaitingPayouts,
  retryPayout,
  markPaidOutside,
}
