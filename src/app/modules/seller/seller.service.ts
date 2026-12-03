import { io } from '../../../server'
import { StatusCodes } from 'http-status-codes'
import { JwtPayload } from 'jsonwebtoken'
import { Types } from 'mongoose'
import ApiError from '../../../errors/ApiError'
import config from '../../../config'
import { USER_ROLES } from '../../../enum/user'
import { User } from '../user/user.model'
import { LiveStream } from '../auction/auction.model'
import { Product } from '../product/product.model'
import { SellerApplication } from './seller.model'
import { NotificationType } from '../notification/notification.interface'
import { notifyUser } from '../notification/notify'
import {
  ISellerApplication,
  ISellerOnboardingState,
  ISellerStripeState,
} from './seller.interface'
import { StripeConnectService } from './stripeConnect.service'

const EMPTY_STRIPE_STATE: ISellerStripeState = {
  detailsSubmitted: false,
  chargesEnabled: false,
  payoutsEnabled: false,
  currentlyDue: [],
  pastDue: [],
}

/**
 * A seller's saved Stripe account that this server's key cannot see — opened
 * in test mode before the switch to live keys. Forget it so the seller is
 * asked to set up payouts again instead of being shown a stale "ready".
 */
const forgetUnknownStripeAccount = async (
  application: ISellerApplication & { save: () => Promise<any> },
): Promise<void> => {
  const previous = application.stripe?.accountId
  application.stripe = { ...EMPTY_STRIPE_STATE }
  await application.save()
  await User.updateOne(
    { _id: application.userId, stripeConnectedAccountId: previous },
    { $unset: { stripeConnectedAccountId: 1 }, $set: { isStripeConnected: false } },
  )
  console.warn(
    `[SellerConnect] Forgot Stripe account ${previous} for seller ${application.userId}: not found with the current key`,
  )
}

/**
 * The seller's usable Stripe account id, opening a new account when there is
 * none or the saved one does not exist for the current key.
 */
const ensureUsableStripeAccount = async (
  application: ISellerApplication & { save: () => Promise<any> },
  email?: string,
): Promise<string> => {
  const saved = application.stripe?.accountId
  if (saved) {
    const account = await StripeConnectService.retrieveAccountIfExists(saved)
    if (account) return saved
    await forgetUnknownStripeAccount(application)
  }
  const account = await StripeConnectService.createConnectedAccount({
    userId: application.userId.toString(),
    email,
  })
  application.stripe = StripeConnectService.mapAccountToState(account)
  await application.save()
  await User.updateOne(
    { _id: application.userId },
    { $set: { stripeConnectedAccountId: account.id, isStripeConnected: false } },
  )
  return account.id
}

/**
 * Stripe reports requirements as dotted keys (`individual.verification.document`).
 * Turn them into something a seller can read.
 */
const humanizeRequirement = (requirement: string): string => {
  const map: Record<string, string> = {
    'individual.verification.document': 'Government ID photo',
    'individual.verification.additional_document': 'Additional ID document',
    'individual.id_number': 'Social Security Number',
    'individual.ssn_last_4': 'Last 4 digits of your SSN',
    'individual.dob.day': 'Date of birth',
    'individual.dob.month': 'Date of birth',
    'individual.dob.year': 'Date of birth',
    'individual.address.line1': 'Home address',
    'individual.first_name': 'First name',
    'individual.last_name': 'Last name',
    'individual.email': 'Email address',
    'individual.phone': 'Phone number',
    external_account: 'Bank account for payouts',
    'business_profile.url': 'Business website',
    'business_profile.mcc': 'Business category',
    'company.tax_id': 'Business tax ID (EIN)',
    'tos_acceptance.date': 'Stripe terms of service',
    'tos_acceptance.ip': 'Stripe terms of service',
  }
  if (map[requirement]) return map[requirement]
  // Fall back to a readable version of the raw key.
  return requirement
    .split('.')
    .pop()!
    .replace(/_/g, ' ')
    .replace(/^\w/, c => c.toUpperCase())
}

const dedupe = (values: string[]): string[] => Array.from(new Set(values))

/**
 * Store review accounts (config.seller.stripeExemptSellerEmails) may sell once
 * AREIS approves them, without finishing Stripe onboarding.
 */
const isStripeExemptSeller = async (
  userId: string | Types.ObjectId,
): Promise<boolean> => {
  const exempt = config.seller.stripeExemptSellerEmails
  if (!exempt.length) return false
  const user = await User.findById(userId).select('email').lean()
  return Boolean(user?.email && exempt.includes(user.email.toLowerCase()))
}

/** Collapse an application document into the state the clients consume. */
const buildOnboardingState = (
  application: ISellerApplication | null,
  stripeExempt = false,
): ISellerOnboardingState => {
  if (!application) {
    return {
      hasApplied: false,
      status: 'not_started',
      applicationComplete: false,
      stripeOnboardingComplete: false,
      stripePayoutReady: false,
      adminApproved: false,
      canSell: false,
      stripe: { ...EMPTY_STRIPE_STATE },
      outstandingRequirements: [],
    }
  }

  const stripe = application.stripe || { ...EMPTY_STRIPE_STATE }
  const stripePayoutReady =
    Boolean(stripe.chargesEnabled) && Boolean(stripe.payoutsEnabled)
  const adminApproved = application.status === 'approved'

  return {
    hasApplied: true,
    status: application.status,
    whatTheySell: application.whatTheySell,
    applicationComplete: true,
    stripeOnboardingComplete: Boolean(stripe.detailsSubmitted),
    stripePayoutReady,
    adminApproved,
    canSell:
      adminApproved &&
      (stripeExempt ||
        !config.seller.requireStripeOnboarding ||
        (Boolean(stripe.detailsSubmitted) && stripePayoutReady)),
    stripe,
    rejectionReason: application.rejectionReason,
    outstandingRequirements: dedupe([
      ...(stripe.pastDue || []),
      ...(stripe.currentlyDue || []),
    ]).map(humanizeRequirement),
    submittedAt: application.submittedAt,
    reviewedAt: application.reviewedAt,
    accessRevokedAt: application.accessRevokedAt,
  }
}

/**
 * Pull the live account state from Stripe and persist it. Also advances the
 * application from `stripe_pending` to `pending_approval` the moment Stripe
 * says the seller finished the hosted form — step 3 of the client's flow.
 */
const syncApplicationWithStripe = async (
  application: ISellerApplication & { save: () => Promise<any> },
): Promise<ISellerApplication> => {
  if (!application.stripe?.accountId) return application

  try {
    const account = await StripeConnectService.retrieveAccountIfExists(
      application.stripe.accountId,
    )
    if (!account) {
      await forgetUnknownStripeAccount(application)
      return application
    }
    application.stripe = StripeConnectService.mapAccountToState(account)

    // Stripe form finished -> hand over to the AREIS admin queue. A seller
    // AREIS already approved before applications existed goes straight back
    // to approved: their AREIS review is done, only Stripe was missing.
    if (
      application.stripe.detailsSubmitted &&
      application.status === 'stripe_pending'
    ) {
      const owner = await User.findById(application.userId).select('sellerVerified')
      if (owner?.sellerVerified) {
        application.status = 'approved'
        application.reviewedAt = application.reviewedAt || new Date()
      } else {
        application.status = 'pending_approval'
      }
    }

    await application.save()

    await User.findByIdAndUpdate(application.userId, {
      $set: {
        stripeConnectedAccountId: application.stripe.accountId,
        isStripeConnected: Boolean(
          application.stripe.chargesEnabled && application.stripe.payoutsEnabled,
        ),
      },
    })
  } catch (error) {
    // A Stripe outage must not break the seller's status screen; serve the
    // last known state instead.
    console.error('[SellerConnect] Failed to sync Stripe account:', error)
  }

  return application
}

// ────────────────────────────────────────────────────────────────────────────
// 1. Seller application  +  2. Stripe onboarding
// ────────────────────────────────────────────────────────────────────────────

const applyAsSeller = async (
  user: JwtPayload,
  payload: {
    whatTheySell: string
    categories?: string[]
    businessName?: string
  },
  ipAddress?: string,
): Promise<{ onboardingUrl: string; state: ISellerOnboardingState }> => {
  const userData = await User.findById(user.userId)
  if (!userData) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
  }

  let application = await SellerApplication.findOne({ userId: user.userId })

  if (application?.status === 'approved') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'You are already an approved seller.',
    )
  }

  if (application?.accessRevokedAt) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'AREIS can restore seller access using your existing application. Contact support for help.',
    )
  }

  // Talk to Stripe before touching the database. If Stripe refuses (outage,
  // platform not set up for Connect, a bad field) nothing is saved, so the
  // admin queue never shows an application with no Stripe account behind it.
  // On a re-apply the existing connected account is reused.
  let stripeState = application?.stripe
  if (
    stripeState?.accountId &&
    application &&
    !(await StripeConnectService.retrieveAccountIfExists(stripeState.accountId))
  ) {
    await forgetUnknownStripeAccount(application as any)
    stripeState = application.stripe
  }
  if (!stripeState?.accountId) {
    const account = await StripeConnectService.createConnectedAccount({
      userId: user.userId.toString(),
      email: userData.email,
    })
    stripeState = StripeConnectService.mapAccountToState(account)
  }

  const acceptance = {
    sellerPolicy: true,
    termsAndConditions: true,
    marketplaceRules: true,
    acceptedAt: new Date(),
    ipAddress,
  }

  if (!application) {
    const userId = new Types.ObjectId(user.userId)
    application = await SellerApplication.findOneAndUpdate(
      { userId },
      {
        $setOnInsert: {
          whatTheySell: payload.whatTheySell,
          categories: payload.categories?.map(id => new Types.ObjectId(id)),
          businessName: payload.businessName,
          policyAcceptance: acceptance,
          status: 'stripe_pending',
          stripe: stripeState,
          submittedAt: new Date(),
        },
      },
      { upsert: true, new: true, runValidators: true },
    )
  } else {
    // Re-applying after a rejection, or editing before Stripe is finished.
    application.whatTheySell = payload.whatTheySell
    application.categories = payload.categories?.map(
      id => new Types.ObjectId(id),
    )
    application.businessName = payload.businessName
    application.policyAcceptance = acceptance
    application.stripe = stripeState
    application.submittedAt = new Date()
    if (application.status === 'rejected') {
      application.status = 'stripe_pending'
      application.rejectionReason = undefined
      application.reviewedAt = undefined
      application.accessRevokedAt = undefined
      application.reviewedBy = undefined
    }
    await application.save()
  }

  const accountId = application?.stripe?.accountId
  if (!accountId) {
    throw new ApiError(StatusCodes.INTERNAL_SERVER_ERROR, 'Stripe account was not saved.')
  }

  if (userData.stripeConnectedAccountId !== accountId) {
    userData.stripeConnectedAccountId = accountId
    await userData.save()
  }

  const onboardingUrl = await StripeConnectService.createOnboardingLink(accountId)

  return {
    onboardingUrl,
    state: buildOnboardingState(application),
  }
}

/** Mint a fresh hosted-onboarding link (the previous one expires quickly). */
const getOnboardingLink = async (
  user: JwtPayload,
): Promise<{ onboardingUrl: string }> => {
  const application = await SellerApplication.findOne({ userId: user.userId })
  if (!application) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'Submit your seller application first.',
    )
  }
  // Opens a fresh account when the saved one predates the live keys.
  const userData = await User.findById(user.userId).select('email')
  const accountId = await ensureUsableStripeAccount(
    application as any,
    userData?.email,
  )

  const onboardingUrl = await StripeConnectService.createOnboardingLink(accountId)
  return { onboardingUrl }
}

/** Express dashboard, for a seller who wants to change bank details later. */
const getStripeDashboardLink = async (
  user: JwtPayload,
): Promise<{ url: string }> => {
  const application = await SellerApplication.findOne({ userId: user.userId })
  if (!application?.stripe?.accountId) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'No Stripe account found.')
  }
  if (!application.stripe.detailsSubmitted) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Finish Stripe onboarding before opening the Stripe dashboard.',
    )
  }
  const url = await StripeConnectService.createLoginLink(
    application.stripe.accountId,
  )
  return { url }
}

// ────────────────────────────────────────────────────────────────────────────
// 3. Return to AREIS — status for the app
// ────────────────────────────────────────────────────────────────────────────

const getMyOnboardingState = async (
  user: JwtPayload,
  options: { refresh?: boolean } = {},
): Promise<ISellerOnboardingState> => {
  let application = await SellerApplication.findOne({ userId: user.userId })

  if (application && options.refresh !== false) {
    application = (await syncApplicationWithStripe(application as any)) as any
  }

  return buildOnboardingState(
    application,
    await isStripeExemptSeller(user.userId),
  )
}

/** Called by the `account.updated` webhook. */
const syncByAccountId = async (accountId: string): Promise<void> => {
  const application = await SellerApplication.findOne({
    'stripe.accountId': accountId,
  })
  if (!application) return
  await syncApplicationWithStripe(application as any)
  io?.to(String(application.userId)).emit('seller-onboarding-updated')
}

/**
 * The seller's own earnings, straight from their Stripe balance. AREIS's 6.5%
 * has already been removed as the application fee and Stripe's processing fee
 * has already been deducted, so these are the figures the seller will
 * actually be paid.
 */
const getMyEarnings = async (user: JwtPayload): Promise<any> => {
  const application = await SellerApplication.findOne({ userId: user.userId })

  if (!application?.stripe?.accountId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Connect your Stripe account to see your earnings.',
    )
  }

  const earnings = await StripeConnectService.getAccountEarnings(
    application.stripe.accountId,
  )

  return {
    ...earnings,
    payoutsEnabled: Boolean(application.stripe.payoutsEnabled),
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 4. Admin review
// ────────────────────────────────────────────────────────────────────────────

const listApplicationsForAdmin = async (
  query: Record<string, any>,
): Promise<any[]> => {
  const filter: Record<string, any> = {}

  if (query.userId) filter.userId = query.userId
  if (query.status) {
    filter.status = query.status
  } else if (!query.userId) {
    // The review queue: everyone who is not already approved.
    filter.status = { $in: ['stripe_pending', 'pending_approval', 'rejected'] }
  }

  const applications = await SellerApplication.find(filter)
    .populate('userId', 'name fullName email profile createdAt')
    .populate('categories', 'name')
    .sort({ submittedAt: -1 })
    .limit(Number(query.limit) || 50)

  return applications.map((app: any) => {
    const seller = app.userId || {}
    const stripe = app.stripe || EMPTY_STRIPE_STATE
    return {
      id: seller._id?.toString() || '',
      applicationId: app._id.toString(),
      name: seller.fullName || seller.name || 'Unnamed seller',
      email: seller.email || '',
      profile: seller.profile,
      requestId: `VER-${app._id.toString().slice(-6).toUpperCase()}`,
      whatTheySell: app.whatTheySell,
      businessName: app.businessName,
      category:
        app.categories?.map((c: any) => c.name).join(', ') || app.whatTheySell,
      submitted: app.submittedAt
        ? new Date(app.submittedAt).toISOString().split('T')[0]
        : '',
      status: app.status,
      policyAcceptance: app.policyAcceptance,
      stripe: {
        connected: Boolean(stripe.accountId),
        accountId: stripe.accountId,
        detailsSubmitted: stripe.detailsSubmitted,
        pendingVerification: dedupe(stripe.pendingVerification || []).map(humanizeRequirement),
        chargesEnabled: stripe.chargesEnabled,
        payoutsEnabled: stripe.payoutsEnabled,
        disabledReason: stripe.disabledReason,
        outstandingRequirements: dedupe([
          ...(stripe.pastDue || []),
          ...(stripe.currentlyDue || []),
        ]).map(humanizeRequirement),
        lastSyncedAt: stripe.lastSyncedAt,
      },
      payoutEligible: Boolean(stripe.chargesEnabled && stripe.payoutsEnabled),
      rejectionReason: app.rejectionReason,
      reviewedAt: app.reviewedAt,
      accessRevokedAt: app.accessRevokedAt,
    }
  })
}

const approveApplication = async (
  userId: string,
  adminId: string,
): Promise<any> => {
  const application = await SellerApplication.findOne({ userId })
  if (!application) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'No seller application found for this user.',
    )
  }

  const restoringAccess = Boolean(application.accessRevokedAt)
  const user = await User.findById(userId)
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')

  await syncApplicationWithStripe(application as any)

  const stripeExempt = await isStripeExemptSeller(userId)
  if (
    !restoringAccess &&
    !stripeExempt &&
    config.seller.requireStripeOnboarding &&
    !application.stripe?.detailsSubmitted
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This seller has not finished Stripe onboarding yet, so they cannot be approved.',
    )
  }

  application.status = 'approved'
  application.reviewedAt = new Date()
  application.reviewedBy = new Types.ObjectId(adminId)
  application.rejectionReason = undefined
  application.accessRevokedAt = undefined
  await application.save()

  if (!user.roles.includes(USER_ROLES.SELLER)) {
    user.roles.push(USER_ROLES.SELLER)
  }
  user.sellerVerified = true
  // They applied in order to sell: land them in seller mode. Leaving
  // activeRole on buyer made every seller-only route (Go Live, ...) answer
  // 403 until they found the role switch themselves.
  user.activeRole = USER_ROLES.SELLER
  await user.save()
  io?.to(userId).emit('seller-onboarding-updated')
  notifyUser(
    userId,
    restoringAccess ? 'Selling access restored' : 'You can sell on AREIS now',
    restoringAccess
      ? 'Your seller account is active again. You can list items and go live.'
      : 'Your seller application was approved. List your first item or go live.',
    NotificationType.SELLER_UPDATE,
    { status: 'approved' },
  )

  return buildOnboardingState(application, stripeExempt)
}

const removeSellerAccess = async (userId: string, adminId: string, reason: string) => {
  if (!Types.ObjectId.isValid(userId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid user ID.')
  }

  const user = await User.findById(userId)
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found.')
  if (user.roles.some(role => role === USER_ROLES.ADMIN || role === USER_ROLES.SUPER_ADMIN)) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Admin accounts cannot be changed to buyer-only.')
  }

  await User.updateOne(
    { _id: userId },
    { $set: { roles: [USER_ROLES.BUYER], activeRole: USER_ROLES.BUYER, sellerVerified: false } },
  )

  const reviewedAt = new Date()
  await SellerApplication.updateOne(
    { userId, status: { $ne: 'rejected' } },
    { $set: { status: 'rejected', reviewedAt, reviewedBy: adminId, rejectionReason: reason, accessRevokedAt: reviewedAt } },
  )

  await Product.updateMany(
    { sellerId: userId, status: 'active', isTradeOnly: { $ne: true } },
    { $set: { status: 'pending' } },
  )

  const streams = await LiveStream.find({
    sellerId: userId,
    status: { $in: ['live', 'scheduled'] },
  }).select('_id')
  const streamIds = streams.map(stream => stream._id)
  await LiveStream.updateMany(
    { _id: { $in: streamIds }, status: { $in: ['live', 'scheduled'] } },
    { $set: { status: 'ended', endedAt: reviewedAt } },
  )
  for (const streamId of streamIds) {
    io?.to(`stream:${streamId}`).to(userId).emit('stream-ended', {
      streamId: String(streamId),
      reason: 'seller_access_removed',
    })
  }

  io?.to(userId).emit('seller-onboarding-updated')
  notifyUser(
    userId,
    'Selling access removed',
    reason
      ? `AREIS removed your selling access: ${reason}`
      : 'AREIS removed your selling access. Contact support if you think this is a mistake.',
    NotificationType.SELLER_UPDATE,
    { status: 'removed' },
  )
}

const rejectApplication = async (
  userId: string,
  adminId: string,
  reason?: string,
): Promise<any> => {
  const application = await SellerApplication.findOne({ userId })
  if (!application) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'No seller application found for this user.',
    )
  }

  application.status = 'rejected'
  application.reviewedAt = new Date()
  application.reviewedBy = new Types.ObjectId(adminId)
  application.rejectionReason = reason
  await application.save()

  const user = await User.findById(userId)
  if (user) {
    user.sellerVerified = false
    user.roles = user.roles.filter(role => role !== USER_ROLES.SELLER)
    await user.save()
  }

  io?.to(userId).emit('seller-onboarding-updated')
  notifyUser(
    userId,
    'Seller application not approved',
    reason
      ? `Your seller application was not approved: ${reason}`
      : 'Your seller application was not approved. You can update it and apply again.',
    NotificationType.SELLER_UPDATE,
    { status: 'rejected' },
  )
  return buildOnboardingState(application)
}

// ────────────────────────────────────────────────────────────────────────────
// 5. Seller activation gate
// ────────────────────────────────────────────────────────────────────────────

/**
 * Section 5 of the client's spec. A seller may list products or go live only
 * when AREIS approved them **and** Stripe will let them take money.
 *
 * Throws a 403 describing the step that is still missing.
 */
const assertSellerCanSell = async (userId: string | Types.ObjectId): Promise<void> => {
  const user = await User.findById(userId).select('sellerVerified')
  if (!user) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Seller not found')
  }

  if (!user.sellerVerified) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Your seller application is still under review by AREIS.',
    )
  }

  if (!config.seller.requireStripeOnboarding) return
  if (await isStripeExemptSeller(userId)) return

  const application = await SellerApplication.findOne({ userId })

  // No grandfathering: sellers approved before Connect existed (no
  // application) must set up Stripe too. Their items could not be bought
  // anyway. The app sends them to the application, which opens Stripe, and
  // they are re-approved automatically once Stripe has their details.
  if (!application?.stripe?.accountId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Connect your Stripe account before listing items or going live.',
    )
  }

  if (!application.stripe.detailsSubmitted) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Finish your Stripe verification before listing items or going live.',
    )
  }

  if (!application.stripe.chargesEnabled || !application.stripe.payoutsEnabled) {
    const missing = dedupe([
      ...(application.stripe.pastDue || []),
      ...(application.stripe.currentlyDue || []),
    ])
      .map(humanizeRequirement)
      .slice(0, 3)

    throw new ApiError(
      StatusCodes.FORBIDDEN,
      missing.length
        ? `Stripe still needs: ${missing.join(', ')}. Finish verification to start selling.`
        : 'Stripe has not cleared your account for payments yet.',
    )
  }
}

export const SellerServices = {
  applyAsSeller,
  getOnboardingLink,
  getStripeDashboardLink,
  getMyOnboardingState,
  getMyEarnings,
  syncByAccountId,
  listApplicationsForAdmin,
  approveApplication,
  rejectApplication,
  removeSellerAccess,
  assertSellerCanSell,
  buildOnboardingState,
}
