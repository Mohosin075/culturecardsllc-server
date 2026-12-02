/**
 * Creates (or refreshes) the two accounts App Store and Google Play reviewers
 * sign in with: a buyer and an approved seller. Safe to run again: existing
 * accounts keep their data and only get the password and flags below reset.
 *
 *   REVIEW_ACCOUNT_PASSWORD=… node dist/scripts/create_review_accounts.js
 *
 * The password is never printed. The seller has no Stripe account; until the
 * platform's Stripe Connect is verified, payouts and auctions show the "set
 * up payouts" step, which the review notes explain.
 */
import mongoose from 'mongoose'
import config from '../config'
import { User } from '../app/modules/user/user.model'
import { SellerApplication } from '../app/modules/seller/seller.model'
import { USER_ROLES, USER_STATUS } from '../enum/user'

const password = process.env.REVIEW_ACCOUNT_PASSWORD || ''
const buyerEmail = (process.env.REVIEW_BUYER_EMAIL || 'review.buyer@areisco.com').toLowerCase()
const sellerEmail = (process.env.REVIEW_SELLER_EMAIL || 'review.seller@areisco.com').toLowerCase()

const shipFrom = {
  name: 'ARIES Review Seller',
  street1: '417 Montgomery St',
  city: 'San Francisco',
  state: 'CA',
  zip: '94104',
  country: 'US',
  phone: '4155550100',
}

const accounts = [
  {
    email: buyerEmail,
    name: 'App Review Buyer',
    username: 'appreviewbuyer',
    roles: [USER_ROLES.BUYER],
    activeRole: USER_ROLES.BUYER,
    sellerVerified: false,
    address: {
      city: 'New York',
      postalCode: '10001',
      country: 'US',
      presentAddress: '350 5th Ave',
      permanentAddress: '350 5th Ave',
    },
  },
  {
    email: sellerEmail,
    name: 'App Review Seller',
    username: 'appreviewseller',
    roles: [USER_ROLES.BUYER, USER_ROLES.SELLER],
    activeRole: USER_ROLES.SELLER,
    sellerVerified: true,
    shipFromAddress: shipFrom,
  },
]

const run = async () => {
  if (password.length < 10) {
    throw new Error('REVIEW_ACCOUNT_PASSWORD is missing or shorter than 10 characters. Nothing changed.')
  }
  await mongoose.connect(config.database_url as string)

  for (const data of accounts) {
    let user: any = await User.findOne({ email: data.email })
    const created = !user
    if (!user) {
      const taken = await User.exists({ username: data.username })
      user = new User({ ...data, username: taken ? undefined : data.username })
    } else {
      // Keep everything the account built up; only make it usable again.
      for (const role of data.roles) if (!user.roles.includes(role)) user.roles.push(role)
      user.activeRole = data.activeRole
      if (data.sellerVerified) user.sellerVerified = true
    }
    user.password = password
    user.verified = true
    user.isOnboardingComplete = true
    user.status = USER_STATUS.ACTIVE
    await user.save()
    console.log(`${created ? 'created' : 'refreshed'} ${data.email} (roles: ${user.roles.join(', ')})`)

    if (data.sellerVerified) {
      await SellerApplication.findOneAndUpdate(
        { userId: user._id },
        {
          $set: { status: 'approved', reviewedAt: new Date() },
          $unset: { rejectionReason: 1, accessRevokedAt: 1 },
          $setOnInsert: {
            whatTheySell: 'Trading cards (App Review account)',
            businessName: 'ARIES Review Seller',
            policyAcceptance: {
              sellerPolicy: true,
              termsAndConditions: true,
              marketplaceRules: true,
              acceptedAt: new Date(),
            },
            stripe: {
              detailsSubmitted: false,
              chargesEnabled: false,
              payoutsEnabled: false,
              currentlyDue: [],
              pastDue: [],
            },
            submittedAt: new Date(),
          },
        },
        { upsert: true, new: true },
      )
      console.log(`seller application for ${data.email}: approved`)
    }
  }
  await mongoose.disconnect()
}

run().catch(async err => {
  console.error('Failed:', err.message)
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
