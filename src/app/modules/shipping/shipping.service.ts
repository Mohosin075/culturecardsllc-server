import { StatusCodes } from 'http-status-codes'
import { Types } from 'mongoose'
import { JwtPayload } from 'jsonwebtoken'
import ApiError from '../../../errors/ApiError'
import { USER_ROLES } from '../../../enum/user'
import { User } from '../user/user.model'
import { Product } from '../product/product.model'
import { Order } from '../order/order.model'
import { LiveStream } from '../auction/auction.model'
import { OrderServices } from '../order/order.service'
import { hasDeliveryAddress } from '../order/orderAddress'
import { NotificationServices } from '../notification/notification.service'
import { notifyUser } from '../notification/notify'
import {
  NotificationChannel,
  NotificationPriority,
  NotificationType,
} from '../notification/notification.interface'
import { IDeliveryStatus, IJourneyUpdate } from '../order/order.interface'
import { IShipFromAddress } from '../user/user.interface'
import { getShippingProvider } from './providers'
import {
  CUSTOM_PACKAGE,
  DEFAULT_PACKAGE,
  DEFAULT_WEIGHT_LB,
  PACKAGE_PRESETS,
} from './shipping.constants'
import {
  Parcel,
  ShippingAddress,
  TrackingStatus,
  TrackingUpdate,
} from './shipping.interface'

const isAdmin = (user: JwtPayload) =>
  user?.role === USER_ROLES.ADMIN || user?.role === USER_ROLES.SUPER_ADMIN

// ── Packages ────────────────────────────────────────────────────────────────

const getPackagePresets = () => PACKAGE_PRESETS

/**
 * The parcel a product ships in. Listings made before presets existed have
 * no package and often no weight, so they fall back to a small bubble mailer
 * of cards rather than failing to quote.
 */
const parcelForProduct = (product: {
  packageType?: string
  packageDimensions?: { lengthIn: number; widthIn: number; heightIn: number }
  shippingWeight?: number
}): Parcel => {
  const weightLb =
    product.shippingWeight && product.shippingWeight > 0
      ? product.shippingWeight
      : DEFAULT_WEIGHT_LB
  const weightOz = Math.max(1, Math.round(weightLb * 16 * 10) / 10)

  if (product.packageType === CUSTOM_PACKAGE && product.packageDimensions) {
    const d = product.packageDimensions
    return { lengthIn: d.lengthIn, widthIn: d.widthIn, heightIn: d.heightIn, weightOz }
  }

  const preset =
    PACKAGE_PRESETS.find(p => p.id === product.packageType) ??
    PACKAGE_PRESETS.find(p => p.id === DEFAULT_PACKAGE)!
  return {
    lengthIn: preset.lengthIn,
    widthIn: preset.widthIn,
    heightIn: preset.heightIn,
    weightOz,
  }
}

// ── Addresses ───────────────────────────────────────────────────────────────

const shipFromToAddress = (a: IShipFromAddress): ShippingAddress => ({
  name: a.name,
  street1: a.street1,
  street2: a.street2,
  city: a.city,
  state: a.state,
  zip: a.zip,
  country: a.country,
  phone: a.phone,
})

const getShipFromAddress = async (userId: string) => {
  const user = await User.findById(userId).select('shipFromAddress').lean()
  return (user as any)?.shipFromAddress?.street1
    ? ((user as any).shipFromAddress as IShipFromAddress)
    : null
}

/** Saves the address a seller ships from, after the carrier accepts it. */
const setShipFromAddress = async (
  userId: string,
  input: Omit<IShipFromAddress, 'verifiedAt'>,
): Promise<IShipFromAddress> => {
  const verification = await getShippingProvider().verifyAddress(
    shipFromToAddress(input as IShipFromAddress),
  )
  if (!verification.valid || !verification.address) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      verification.errors.join(' ') || 'This address could not be verified.',
    )
  }

  const a = verification.address
  const shipFromAddress: IShipFromAddress = {
    name: input.name,
    street1: a.street1,
    street2: a.street2,
    city: a.city,
    state: a.state,
    zip: a.zip,
    country: a.country,
    phone: input.phone,
    verifiedAt: new Date(),
  }
  await User.updateOne({ _id: userId }, { $set: { shipFromAddress } })
  return shipFromAddress
}

/** Orders store the buyer's address in the older street/postalCode shape. */
const orderAddressToShippingAddress = (
  a: any,
  name?: string,
): ShippingAddress | null => {
  if (!hasDeliveryAddress(a)) return null
  return {
    name,
    street1: a.street,
    city: a.city,
    state: a.state,
    zip: a.postalCode,
    country: a.country || 'US',
  }
}

// ── Rates ───────────────────────────────────────────────────────────────────

/** Live rates for shipping one product to the buyer's address. */
const quoteRatesForProduct = async (input: {
  productId: string
  toAddress: ShippingAddress
}) => {
  if (!Types.ObjectId.isValid(input.productId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid product id.')
  }
  const product = await Product.findById(input.productId)
    .select('sellerId shippingWeight packageType packageDimensions isTradeOnly')
    .lean()
  if (!product) throw new ApiError(StatusCodes.NOT_FOUND, 'Product not found.')

  const from = await getShipFromAddress(String(product.sellerId))
  if (!from) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'The seller has not set a shipping address yet, so shipping cannot be calculated.',
    )
  }

  const parcel = parcelForProduct(product as any)
  const quote = await getShippingProvider().getRates(
    shipFromToAddress(from),
    input.toAddress,
    parcel,
  )
  return {
    provider: getShippingProvider().name,
    shipmentId: quote.shipmentId,
    parcel,
    rates: [...quote.rates].sort((a, b) => a.amount - b.amount),
  }
}

/**
 * The buyer adds or fixes the delivery address on their order before it ships
 * (a giveaway or auction win starts with "N/A" when nothing was saved). The
 * carrier checks it first. In a show, every unshipped order of this buyer from
 * that show goes in one box, so they all get the address. If the buyer has no
 * saved address yet, this one is saved for their next win.
 */
const setOrderDeliveryAddress = async (
  user: JwtPayload,
  orderId: string,
  input: Omit<ShippingAddress, 'company' | 'email'>,
) => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid order id.')
  }
  const order = await Order.findById(orderId)
  if (!order) throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found.')
  if (String(order.buyerId) !== String(user.userId)) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Only the buyer can change the delivery address.')
  }
  if (order.deliveryStatus !== 'pending') {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This order has already shipped or was cancelled.')
  }
  if (order.shipment?.shipmentId && !order.shipment.refundedAt) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'The seller already made the shipping label. Message the seller to change the address.',
    )
  }

  const verification = await getShippingProvider().verifyAddress({
    ...input,
    country: input.country || 'US',
  })
  if (!verification.valid || !verification.address) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      verification.errors.join(' ') || 'This address could not be verified.',
    )
  }
  const a = verification.address
  const shippingAddress = {
    street: [a.street1, a.street2].filter(Boolean).join(', '),
    city: a.city,
    state: a.state,
    postalCode: a.zip,
    country: a.country || 'US',
  }

  const filter: Record<string, unknown> = order.streamId
    ? {
        streamId: order.streamId,
        sellerId: order.sellerId,
        buyerId: order.buyerId,
        deliveryStatus: 'pending',
        $or: [
          { 'shipment.shipmentId': { $exists: false } },
          { 'shipment.refundedAt': { $exists: true } },
        ],
      }
    : { _id: order._id }
  await Order.updateMany(filter, { $set: { shippingAddress } })

  const buyer = await User.findById(user.userId).select('shipFromAddress fullName name').lean()
  if (!(buyer as any)?.shipFromAddress?.street1) {
    await User.updateOne(
      { _id: user.userId },
      {
        $set: {
          shipFromAddress: {
            name: input.name || (buyer as any)?.fullName || (buyer as any)?.name,
            street1: a.street1,
            street2: a.street2,
            city: a.city,
            state: a.state,
            zip: a.zip,
            country: a.country || 'US',
            phone: input.phone,
            verifiedAt: new Date(),
          },
        },
      },
    )
  }

  NotificationServices.createNotification({
    userId: String(order.sellerId),
    title: 'Delivery address added',
    content: `${(buyer as any)?.fullName || (buyer as any)?.name || 'The buyer'} added their delivery address. You can make the label now.`,
    type: NotificationType.ORDER_UPDATE,
    channel: NotificationChannel.PUSH,
    priority: NotificationPriority.MEDIUM,
    metadata: { orderId: String(order._id) },
    actionUrl: order.streamId ? `/sell/shows/${order.streamId}` : '/sell/sold',
    actionText: 'Ship it',
  }).catch(err => console.error('Failed to notify seller of new address:', err))

  return Order.findById(orderId)
}

// ── Labels ──────────────────────────────────────────────────────────────────

/** "USPS Ground Advantage", not "USPS GroundAdvantage", in tracking text. */
const SERVICE_NAMES: Record<string, string> = {
  GroundAdvantage: 'Ground Advantage',
  Priority: 'Priority Mail',
  Express: 'Priority Mail Express',
}
const serviceLabel = (carrier: string, service: string) =>
  `${carrier} ${SERVICE_NAMES[service] || service}`.trim()

/** Stops a double tap from buying two labels for one order. */
const labelsInFlight = new Set<string>()

/**
 * Buys the shipping label for a paid order. The seller (or an admin) calls
 * this when they are ready to ship. Buying again returns the label already
 * bought rather than paying twice.
 */
const buyLabelForOrder = async (
  user: JwtPayload,
  orderId: string,
  options: { service?: string } = {},
) => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid order id.')
  }
  const order = await Order.findById(orderId)
  if (!order) throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found.')

  if (String(order.sellerId) !== String(user.userId) && !isAdmin(user)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Only the seller can buy the label for this order.',
    )
  }
  if (order.paymentStatus !== 'paid') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This order has not been paid, so no label can be bought.',
    )
  }
  if (order.deliveryStatus === 'cancelled') {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This order was cancelled.')
  }
  const showGroup = order.streamId ? {
    streamId: order.streamId,
    sellerId: order.sellerId,
    buyerId: order.buyerId,
    paymentStatus: 'paid',
    deliveryStatus: { $ne: 'cancelled' },
  } : null

  if (showGroup) {
    const show = await LiveStream.findById(order.streamId).select('status')
    if (show?.status !== 'ended') {
      throw new ApiError(StatusCodes.CONFLICT, 'End the show before buying a shipment label.')
    }
    const anchor = await Order.findOne({
      ...showGroup,
      bundledWithOrderId: { $exists: false },
      'shipment.shipmentId': { $exists: true },
      'shipment.refundedAt': { $exists: false },
    }) || await Order.findOne(showGroup).sort({ createdAt: 1, _id: 1 })

    if (anchor?.shipment?.shipmentId && !anchor.shipment.refundedAt &&
        !anchor.bundledWithOrderId &&
        order.shipment?.shipmentId !== anchor.shipment.shipmentId) {
      await Order.updateOne({ _id: order._id }, {
        $set: {
          bundledWithOrderId: anchor._id,
          shipment: anchor.shipment,
          shippingLabelUrl: anchor.shippingLabelUrl,
          'trackingDetails.carrier': anchor.trackingDetails?.carrier,
          'trackingDetails.trackingNumber': anchor.trackingDetails?.trackingNumber,
        },
      })
      return Order.findById(orderId)
    }
    if (anchor && String(anchor._id) !== orderId) {
      await buyLabelForOrder(user, String(anchor._id), options)
      return Order.findById(orderId)
    }
  }

  if (order.shipment?.shipmentId && !order.shipment.refundedAt &&
      (!showGroup || !order.bundledWithOrderId)) {
    return order
  }

  // Preserve legacy non-show bundles.
  if (!showGroup && order.bundledWithOrderId) {
    await buyLabelForOrder(user, String(order.bundledWithOrderId), options)
    return Order.findById(orderId)
  }

  const lockKey = showGroup
    ? [showGroup.streamId, showGroup.sellerId, showGroup.buyerId].join(':')
    : orderId
  if (labelsInFlight.has(lockKey)) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'The label for this order is already being created. Please wait a moment.',
    )
  }
  labelsInFlight.add(lockKey)

  try {
    const [from, product, buyer] = await Promise.all([
      getShipFromAddress(String(order.sellerId)),
      Product.findById(order.productId)
        .select('shippingWeight packageType packageDimensions')
        .lean(),
      User.findById(order.buyerId).select('fullName name').lean(),
    ])

    if (!from) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'Add your shipping address before buying a label.',
      )
    }
    let deliveryAddress: any = order.shippingAddress
    if (!hasDeliveryAddress(deliveryAddress) && showGroup) {
      // One box per buyer: a giveaway may lack the address their paid win has.
      const siblings = await Order.find(showGroup).select('shippingAddress').lean()
      deliveryAddress =
        siblings.map(item => item.shippingAddress).find(hasDeliveryAddress) ?? deliveryAddress
    }
    const to = orderAddressToShippingAddress(
      deliveryAddress,
      (buyer as any)?.fullName || (buyer as any)?.name,
    )
    if (!to) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        "This order has no complete delivery address. Ask the buyer to update it before shipping.",
      )
    }

    const provider = getShippingProvider()
    const parcel = parcelForProduct((product as any) || {})
    if (showGroup) {
      const items = await Order.find(showGroup).populate('productId', 'shippingWeight packageType packageDimensions').lean()
      if (items.length > 1) {
        const itemParcels = items.map(item =>
          parcelForProduct({
            ...(item.productId as any),
            shippingWeight: (item.productId as any)?.shippingWeight || item.shippingWeight,
          }),
        )
        parcel.weightOz = itemParcels.reduce((sum, item) => sum + item.weightOz, 0)
        parcel.lengthIn = Math.max(...itemParcels.map(item => item.lengthIn))
        parcel.widthIn = Math.max(...itemParcels.map(item => item.widthIn))
        parcel.heightIn = itemParcels.reduce((sum, item) => sum + item.heightIn, 0)
      }
    }
    const fromAddress = shipFromToAddress(from)
    const quote = await provider.getRates(fromAddress, to, parcel)
    const sorted = [...quote.rates].sort((a, b) => a.amount - b.amount)
    // Default to the service the buyer paid for at checkout.
    const wanted = options.service || order.shippingService
    const rate =
      (wanted && sorted.find(r => r.service === wanted)) || sorted[0]

    const label = await provider.buyLabel({
      shipmentId: quote.shipmentId,
      rateId: rate.id,
      from: fromAddress,
      to,
      parcel,
    })

    order.shipment = {
      provider: provider.name,
      shipmentId: label.shipmentId,
      rateId: label.rateId,
      carrier: label.carrier,
      service: label.service,
      labelCost: label.cost,
      trackerId: label.trackerId,
      trackingStatus: 'pre_transit',
      purchasedAt: new Date(),
      test: label.test || provider.name === 'mock',
    }
    order.shippingLabelUrl = label.labelUrl
    order.shippingWeight = Number((parcel.weightOz / 16).toFixed(2))
    if (!order.trackingDetails) {
      order.trackingDetails = { journeyUpdates: [] } as any
    }
    order.trackingDetails.carrier = label.carrier
    order.trackingDetails.trackingNumber = label.trackingCode
    const labelCreated = {
      status: 'Label Created',
      description: `${serviceLabel(label.carrier, label.service)} label created. Waiting for the seller to drop it off.`,
      location: `${from.city}, ${from.state}`,
      timestamp: new Date(),
    }
    order.trackingDetails.journeyUpdates.push(labelCreated)
    if (showGroup) order.bundledWithOrderId = undefined
    await order.save()

    // Orders bundled into this one travel in the same package.
    await Order.updateMany(
      showGroup ? { ...showGroup, _id: { $ne: order._id } } : { bundledWithOrderId: order._id },
      {
        $set: {
          ...(showGroup && { bundledWithOrderId: order._id }),
          shipment: order.shipment,
          shippingLabelUrl: order.shippingLabelUrl,
          'trackingDetails.carrier': label.carrier,
          'trackingDetails.trackingNumber': label.trackingCode,
        },
        $push: { 'trackingDetails.journeyUpdates': labelCreated },
      },
    )
    notifyUser(
      order.buyerId,
      'Your order is packed',
      `The seller bought a ${serviceLabel(label.carrier, label.service)} label. You'll get tracking updates once it ships.`,
      NotificationType.ORDER_UPDATE,
      { orderId: String(order._id), deliveryStatus: 'pending' },
    )
    return order
  } finally {
    labelsInFlight.delete(lockKey)
  }
}

/**
 * Voids an unused label so ARIES gets the postage back, for example when the
 * seller picked the wrong package. Every order sharing that label (a show's
 * bundle) loses it too, and the seller can buy a fresh one afterwards.
 */
const voidLabelForOrder = async (user: JwtPayload, orderId: string) => {
  if (!Types.ObjectId.isValid(orderId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid order id.')
  }
  const order = await Order.findById(orderId)
  if (!order) throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found.')
  if (String(order.sellerId) !== String(user.userId) && !isAdmin(user)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Only the seller can void the label for this order.',
    )
  }
  const shipment = order.shipment
  if (!shipment?.shipmentId || shipment.refundedAt) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This order has no label to void.')
  }
  if (shipment.trackingStatus && shipment.trackingStatus !== 'pre_transit') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This package is already with the carrier, so its label cannot be voided.',
    )
  }
  const provider = getShippingProvider()
  if (shipment.provider !== provider.name) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'This label was bought through a different shipping service, so it cannot be voided here. Please contact support.',
    )
  }

  await provider.refundLabel(shipment.shipmentId)

  const voided = {
    status: 'Label Voided',
    description: 'The seller voided this shipping label. A new label will be created before shipping.',
    timestamp: new Date(),
  }
  await Order.updateMany(
    { 'shipment.shipmentId': shipment.shipmentId },
    {
      $set: { 'shipment.refundedAt': new Date() },
      $unset: { shippingLabelUrl: '', 'trackingDetails.trackingNumber': '' },
      $push: { 'trackingDetails.journeyUpdates': voided },
    },
  )
  return Order.findById(orderId)
}

// ── Tracking ────────────────────────────────────────────────────────────────

const STATUS_TITLES: Record<TrackingStatus, string> = {
  pre_transit: 'Label Created',
  in_transit: 'In Transit',
  out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered',
  return_to_sender: 'Returning to Sender',
  failure: 'Delivery Problem',
  unknown: 'Shipment Update',
}

const deliveryStatusFor = (
  status: TrackingStatus,
): IDeliveryStatus | null => {
  if (status === 'in_transit' || status === 'out_for_delivery') return 'shipped'
  if (status === 'delivered') return 'delivered'
  return null
}

/**
 * Records what the carrier reported. New events are added to the order's
 * journey; when the package moves to a new stage (shipped, delivered) the
 * last event goes through OrderServices.updateOrderJourney so the buyer gets
 * the usual chat message and push notification.
 *
 * Every order with this tracking number is updated, so orders bundled into
 * one package all follow it. Returns the main (first) order.
 */
const applyTrackingUpdate = async (update: TrackingUpdate) => {
  if (!update.trackingCode) return null
  const orders = await Order.find({
    'trackingDetails.trackingNumber': update.trackingCode,
  }).sort({ createdAt: 1 })
  if (!orders.length) return null

  for (const order of orders) {
    await applyTrackingToOrder(order, update)
  }
  return Order.findById(orders[0]._id)
}

const applyTrackingToOrder = async (
  order: InstanceType<typeof Order>,
  update: TrackingUpdate,
) => {
  const seen = new Set(
    (order.trackingDetails?.journeyUpdates || []).map(
      j => `${new Date(j.timestamp).getTime()}|${j.description}`,
    ),
  )
  const fresh: IJourneyUpdate[] = [...update.events]
    .sort((a, b) => a.datetime.getTime() - b.datetime.getTime())
    .map(e => ({
      status: STATUS_TITLES[e.status],
      description: e.message,
      location: e.location,
      timestamp: e.datetime,
    }))
    .filter(j => !seen.has(`${j.timestamp.getTime()}|${j.description}`))

  const nextDelivery = deliveryStatusFor(update.status)
  const stageChanged =
    nextDelivery !== null &&
    nextDelivery !== order.deliveryStatus &&
    order.deliveryStatus !== 'cancelled' &&
    // Never move a delivered order back to shipped on a late event.
    !(order.deliveryStatus === 'delivered' && nextDelivery === 'shipped')

  const announce = stageChanged ? fresh.pop() : undefined

  order.trackingDetails.journeyUpdates.push(...fresh)
  if (update.estimatedDelivery) {
    order.trackingDetails.estimatedDelivery = update.estimatedDelivery
  }
  if (order.shipment) order.shipment.trackingStatus = update.status
  await order.save()

  if (stageChanged && nextDelivery) {
    await OrderServices.updateOrderJourney(
      String(order._id),
      announce ?? {
        status: STATUS_TITLES[update.status],
        description: STATUS_TITLES[update.status],
        timestamp: new Date(),
      },
      nextDelivery,
    )
  }
}

/** Tracking webhook from whichever carrier provider is switched on. */
const handleTrackingWebhook = async (
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  query?: Record<string, unknown>,
) => {
  const update = getShippingProvider().parseTrackingWebhook(rawBody, headers, query)
  if (!update) return
  await applyTrackingUpdate(update)
  // Trade labels (participant ↔ ARIES). Imported lazily: the trade module
  // imports this one.
  const { TradeFulfillment } = await import('../trade/tradeFulfillment.service')
  await TradeFulfillment.applyTrackingUpdate(update)
}

const MOCK_STEPS: { status: TrackingStatus; message: string }[] = [
  { status: 'in_transit', message: 'Accepted at USPS origin facility' },
  { status: 'in_transit', message: 'Arrived at USPS regional facility' },
  { status: 'out_for_delivery', message: 'Out for delivery' },
  { status: 'delivered', message: 'Delivered, in/at mailbox' },
]

/**
 * Mock provider only: moves an order's package one step along, standing in
 * for the carrier's tracking webhook so the app's tracking screen can be
 * tested.
 */
const simulateTrackingStep = async (orderId: string) => {
  if (getShippingProvider().name !== 'mock') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Tracking can only be simulated with the mock shipping provider.',
    )
  }
  const order = await Order.findById(orderId)
  const code = order?.trackingDetails?.trackingNumber
  if (!order?.shipment?.shipmentId || !code) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Buy a label for this order first.')
  }
  const done = (order.trackingDetails.journeyUpdates || []).filter(j =>
    MOCK_STEPS.some(s => s.message === j.description),
  ).length
  const step = MOCK_STEPS[done]
  if (!step) return order

  const to = order.shippingAddress as any
  return applyTrackingUpdate({
    trackingCode: code,
    status: step.status,
    events: [
      {
        status: step.status,
        message: step.message,
        location:
          step.status === 'in_transit' && done === 0
            ? undefined
            : [to?.city, to?.state].filter(Boolean).join(', ') || undefined,
        datetime: new Date(),
      },
    ],
  })
}

export const ShippingServices = {
  getPackagePresets,
  parcelForProduct,
  getShipFromAddress,
  setShipFromAddress,
  quoteRatesForProduct,
  buyLabelForOrder,
  voidLabelForOrder,
  setOrderDeliveryAddress,
  applyTrackingUpdate,
  handleTrackingWebhook,
  simulateTrackingStep,
}
