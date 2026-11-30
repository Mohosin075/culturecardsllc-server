/**
 * After the switch from Stripe test keys to live keys, sellers still carry the
 * connected-account ids they opened in test mode. Those accounts do not exist
 * for the live key, so buyers would be sent to a charge that fails.
 *
 * This checks every saved seller account against the current key and, for
 * the ones Stripe does not know, clears the seller's Stripe state so the app
 * asks them to set up payouts again. Nothing else is touched.
 *
 * Dry run by default; APPLY=1 makes the changes.
 *   node dist/scripts/forget_unknown_stripe_accounts.js
 *   APPLY=1 node dist/scripts/forget_unknown_stripe_accounts.js
 */
import mongoose from 'mongoose'
import config from '../config'
import { SellerApplication } from '../app/modules/seller/seller.model'
import { User } from '../app/modules/user/user.model'
import { StripeConnectService } from '../app/modules/seller/stripeConnect.service'

const apply = process.env.APPLY === '1'

const EMPTY_STRIPE_STATE = {
  detailsSubmitted: false,
  chargesEnabled: false,
  payoutsEnabled: false,
  currentlyDue: [],
  pastDue: [],
}

const run = async () => {
  const key = config.stripe.stripeSecretKey || ''
  const mode = /^(sk|rk)_live_/.test(key) ? 'live' : /^(sk|rk)_test_/.test(key) ? 'test' : 'unknown'
  console.log(`== Stripe key mode: ${mode}; ${apply ? 'APPLYING changes' : 'dry run (APPLY=1 to change)'}`)
  if (mode === 'unknown') throw new Error('No usable Stripe key in .env')

  await mongoose.connect(config.database_url as string)

  const apps = await SellerApplication.find({ 'stripe.accountId': { $exists: true, $ne: null } })
  let kept = 0
  let forgotten = 0
  for (const app of apps) {
    const accountId = app.stripe!.accountId as string
    const account = await StripeConnectService.retrieveAccountIfExists(accountId)
    if (account) {
      kept++
      continue
    }
    forgotten++
    console.log(`unknown account ${accountId} (seller ${app.userId}, status ${app.status})`)
    if (apply) {
      app.stripe = { ...EMPTY_STRIPE_STATE } as any
      await app.save()
      await User.updateOne(
        { _id: app.userId, stripeConnectedAccountId: accountId },
        { $unset: { stripeConnectedAccountId: 1 }, $set: { isStripeConnected: false } },
      )
    }
  }

  // Users pointing at an account with no application behind it.
  const known = new Set(
    (await SellerApplication.find({ 'stripe.accountId': { $exists: true, $ne: null } }).select('stripe.accountId'))
      .map(a => a.stripe?.accountId),
  )
  const orphans = await User.find({ stripeConnectedAccountId: { $exists: true, $ne: null } }).select('stripeConnectedAccountId')
  let orphanCleared = 0
  for (const u of orphans) {
    const accountId = (u as any).stripeConnectedAccountId as string
    if (known.has(accountId)) continue
    if (await StripeConnectService.retrieveAccountIfExists(accountId)) continue
    orphanCleared++
    if (apply) {
      await User.updateOne({ _id: u._id }, { $unset: { stripeConnectedAccountId: 1 }, $set: { isStripeConnected: false } })
    }
  }

  console.log(`== sellers checked: ${apps.length}; still valid: ${kept}; ${apply ? 'cleared' : 'would clear'}: ${forgotten}`)
  console.log(`== users with an account but no application ${apply ? 'cleared' : 'to clear'}: ${orphanCleared}`)
  await mongoose.disconnect()
}

run().catch(async err => {
  console.error('Failed:', err.message)
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
