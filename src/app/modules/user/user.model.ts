import { Schema, model } from 'mongoose'
import bcrypt from 'bcrypt'
import { IUser, UserModel } from './user.interface'
import { USER_ROLES, USER_STATUS } from '../../../enum/user'

// ------------------ USER SCHEMA ------------------
const UserSchema = new Schema<IUser, UserModel>(
  {
    name: { type: String, trim: true },
    fullName: { type: String, trim: true },
    username: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
    email: { type: String, unique: true, lowercase: true, required: true },
    profile: { type: String, default: '' },
    coverPhoto: { type: String, default: '' },
    phone: { type: String },
    description: { type: String },
    interest: { type: [String] },

    status: {
      type: String,
      enum: Object.values(USER_STATUS),
      default: USER_STATUS.ACTIVE,
    },
    verified: { type: Boolean, default: false },
    sellerVerified: { type: Boolean, default: false },
    isCelebrity: { type: Boolean, default: false },

    address: {
      city: String,
      postalCode: String,
      country: String,
      permanentAddress: String,
      presentAddress: String,
    },

    shipFromAddress: {
      name: String,
      street1: String,
      street2: String,
      city: String,
      state: String,
      zip: String,
      country: String,
      phone: String,
      verifiedAt: Date,
    },

    location: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        default: [0, 0], // [longitude, latitude]
      },
    },
    subscribe: { type: Boolean, default: false },
    stripeCustomerId: { type: String },
    stripeConnectedAccountId: { type: String },
    isStripeConnected: { type: Boolean, default: false },
    // Direct charges run on the seller's connected account, where the
    // platform's Customer objects do not exist. One Customer is created per
    // connected account this user has bought from: acct_xxx -> cus_xxx.
    stripeConnectedCustomerIds: {
      type: Map,
      of: String,
      default: undefined,
    },
    subscriptionStatus: { type: String },
    subscriptionTier: { type: String },
    trialUsed: { type: Boolean, default: false },
    subscriptionExpiresAt: { type: Date },
    isOnline: { type: Boolean, default: false },
    lastActive: { type: Date, default: Date.now },

    // Never returned unless a query asks for it with .select('+password').
    password: { type: String, minlength: 6, select: false },
    roles: {
      type: [String],
      enum: Object.values(USER_ROLES),
      default: [USER_ROLES.BUYER],
    },
    activeRole: {
      type: String,
      enum: Object.values(USER_ROLES),
      default: USER_ROLES.BUYER,
    },
    appId: { type: String },
    provider: { type: String },
    deviceToken: { type: String },
    timezone: { type: String, default: 'UTC' },
    isOnboardingComplete: { type: Boolean, default: false },
    promoCode: { type: String, uppercase: true, trim: true },
    referredByPartnerId: { type: Schema.Types.ObjectId, ref: 'Partner' },

    settings: {
      pushNotification: { type: Boolean, default: true },
      emailNotification: { type: Boolean, default: true },
      locationService: { type: Boolean, default: true },
      profileStatus: { type: String, default: 'public' },
    },

    // OTP / reset / lockout state: hidden by default. Load it with
    // .select(AUTH_FIELDS); a bare '+authentication' does NOT include these.
    authentication: {
      restrictionLeftAt: { type: Date, default: null, select: false },
      resetPassword: { type: Boolean, default: false, select: false },
      wrongLoginAttempts: { type: Number, default: 0, select: false },
      passwordChangedAt: { type: Date, select: false },
      oneTimeCode: { type: String, select: false },
      latestRequestAt: { type: Date, default: Date.now, select: false },
      expiresAt: { type: Date, select: false },
      requestCount: { type: Number, default: 0, select: false },
      authType: { type: String, enum: ['createAccount', 'resetPassword'], select: false },
    },
    blockedUsers: {
      type: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        if (typeof ret.profile === 'string' && ret.profile.includes('1767048629458-l94gk7')) {
          ret.profile = ''
        }
        return ret
      },
    },
    toObject: {
      virtuals: true,
      transform: (_doc, ret) => {
        if (typeof ret.profile === 'string' && ret.profile.includes('1767048629458-l94gk7')) {
          ret.profile = ''
        }
        return ret
      },
    },
  },
)

// ------------------ INDEXES ------------------
UserSchema.index({ location: '2dsphere' }) // Geo queries support

// ------------------ PRE HOOKS ------------------
UserSchema.pre('save', async function (next) {
  const user = this as any
  if (!user.isModified('password')) return next()
  user.password = await bcrypt.hash(user.password, 10)
  next()
})

// ------------------ STATIC METHODS ------------------
UserSchema.statics.isPasswordMatched = async function (
  givenPassword: string,
  savedPassword: string,
): Promise<boolean> {
  return bcrypt.compare(givenPassword, savedPassword)
}

// ------------------ MODEL ------------------
/** Select string that loads every hidden authentication sub-field. */
export const AUTH_FIELDS = [
  'restrictionLeftAt', 'resetPassword', 'wrongLoginAttempts', 'passwordChangedAt',
  'oneTimeCode', 'latestRequestAt', 'expiresAt', 'requestCount', 'authType',
].map(f => `+authentication.${f}`).join(' ')

// Performance Phase 2 (docs/PERFORMANCE_AUDIT.md section 6): additive, non-unique.
UserSchema.index({ blockedUsers: 1 }) // "who blocked me" on every stream list

export const User = model<IUser, UserModel>('User', UserSchema)
