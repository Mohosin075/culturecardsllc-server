import { Schema, model, Document } from 'mongoose'
import { IPlatformSettings } from './dashboard.interface'

export type ISystemSettingsDocument = {} & IPlatformSettings & Document

const systemSettingsSchema = new Schema<ISystemSettingsDocument>(
  {
    // Revenue figures count only from this date (earlier = testing).
    revenueStartDate: { type: Date },
    commissionSettings: {
      purchaseCommission: { type: Number, default: 5 },
      tradeCommission: { type: Number, default: 2.5 },
    },
    // Defaults from the client's Areis/Stripe spec.
    marketplaceFees: {
      saleFeePercent: { type: Number, default: 6.5 },
      tradeFeePercentPerSide: { type: Number, default: 4 },
      stripePercent: { type: Number, default: 2.9 },
      stripeFlatFee: { type: Number, default: 0.3 },
    },
    payoutRules: {
      releaseTrigger: {
        type: String,
        enum: ['delivered', 'in_transit'],
        default: 'delivered',
      },
      trustedSellerEnabled: { type: Boolean, default: true },
      trustedReleaseTrigger: {
        type: String,
        enum: ['delivered', 'in_transit', 'immediate'],
        default: 'in_transit',
      },
      trustedMinDeliveredSales: { type: Number, default: 500, min: 1 },
      trustedMaxRefundPercent: { type: Number, default: 3, min: 0, max: 100 },
      trustedMaxDisputePercent: { type: Number, default: 0.75, min: 0, max: 100 },
    },
    tradeRules: {
      materialFee: { type: Number, default: 2 },
      paymentWindowHours: { type: Number, default: 48 },
      shipByBusinessDays: { type: Number, default: 7 },
    },
    paymentGateway: {
      primaryProcessor: { type: String, default: 'Stripe' },
      apiKey: { type: String, default: 'sk_live_*******************' },
      enableTestMode: { type: Boolean, default: false },
    },
    notificationSettings: {
      newOrderNotifications: { type: Boolean, default: true },
      disputeAlerts: { type: Boolean, default: true },
      systemAlerts: { type: Boolean, default: true },
    },
    securitySettings: {
      twoFactorAuthentication: { type: Boolean, default: true },
      ipWhitelist: { type: Boolean, default: false },
      sessionTimeout: { type: Number, default: 30 },
    },
  },
  {
    timestamps: true,
  },
)

export const SystemSettings = model<ISystemSettingsDocument>(
  'SystemSettings',
  systemSettingsSchema,
)
export default SystemSettings
