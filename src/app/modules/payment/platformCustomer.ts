import { StatusCodes } from 'http-status-codes'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { User } from '../user/user.model'

/** The stored customer belongs to other Stripe keys, or was deleted. */
export const isMissingCustomer = (err: any) =>
  err?.code === 'resource_missing' ||
  /no such customer/i.test(err?.message || '')

/** The buyer's Customer on the AREIS account; made on first use. */
export const getOrCreateStripeCustomer = async (userData: any): Promise<string> => {
  let customerId = userData.stripeCustomerId
  if (customerId) {
    try {
      const existing: any = await stripe.customers.retrieve(customerId)
      if (existing?.deleted) customerId = undefined
    } catch (err: any) {
      if (isMissingCustomer(err)) {
        customerId = undefined
      } else {
        throw err
      }
    }
  }

  if (!customerId) {
    const customer = await stripe.customers.create({
      email: userData.email,
      name: userData.fullName || userData.name || '',
      metadata: { userId: userData._id.toString() },
    })
    customerId = customer.id
    userData.stripeCustomerId = customerId
    await userData.save()
  }

  return customerId
}

export const platformCustomerFor = async (userId: string): Promise<string> => {
  const user = await User.findById(userId)
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
  return getOrCreateStripeCustomer(user)
}
