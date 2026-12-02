/**
 * Creates a dashboard admin for a given email.
 *
 *   NEW_ADMIN_EMAIL=… [NEW_ADMIN_ROLE=super_admin|admin] [NEW_ADMIN_NAME=…]
 *   [NEW_ADMIN_PASSWORD=…] node dist/scripts/create_admin_account.js
 *
 * Without NEW_ADMIN_PASSWORD a random one nobody knows is set; the admin then
 * uses "Forgot Password" on the dashboard. The password is never printed.
 * If an account already uses the email, nothing is changed unless
 * GRANT_EXISTING=1: then the role is added to that account (its app roles and
 * active role stay as they are) and NEW_ADMIN_PASSWORD, if set, replaces its
 * password.
 */
import crypto from 'crypto'
import mongoose from 'mongoose'
import config from '../config'
import { User } from '../app/modules/user/user.model'
import { USER_ROLES, USER_STATUS } from '../enum/user'

const email = (process.env.NEW_ADMIN_EMAIL || '').trim().toLowerCase()
const role =
  process.env.NEW_ADMIN_ROLE === 'admin' ? USER_ROLES.ADMIN : USER_ROLES.SUPER_ADMIN
const name = (process.env.NEW_ADMIN_NAME || '').trim() || 'ARIES Admin'
const given = process.env.NEW_ADMIN_PASSWORD || ''
const grantExisting = process.env.GRANT_EXISTING === '1'

const run = async () => {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('NEW_ADMIN_EMAIL is missing or not an email. Nothing changed.')
  }
  if (given && given.length < 8) {
    throw new Error('NEW_ADMIN_PASSWORD is shorter than 8 characters. Nothing changed.')
  }
  await mongoose.connect(config.database_url as string)

  if (grantExisting) {
    const user: any = await User.findOne({ email })
    if (user) {
      if (!user.roles.includes(role)) user.roles.push(role)
      if (given) user.password = given
      user.verified = true
      await user.save()
      console.log(`== ${email} now has roles: ${user.roles.join(', ')} (app role unchanged: ${user.activeRole})`)
      console.log(given ? '== password replaced with the NEW_ADMIN_PASSWORD secret' : '== password unchanged')
      await mongoose.disconnect()
      return
    }
  }

  const existing: any = await User.findOne({ email }).select('roles status').lean()
  if (existing) {
    console.log(
      `== an account already uses ${email} (roles: ${(existing.roles || []).join(', ')}, status: ${existing.status}). Nothing changed.`,
    )
    await mongoose.disconnect()
    return
  }

  await User.create({
    email,
    name,
    password: given || crypto.randomBytes(24).toString('base64url'),
    roles: [role],
    activeRole: role,
    status: USER_STATUS.ACTIVE,
    verified: true,
  })
  console.log(`== created ${role} ${email}`)
  console.log(
    given
      ? '== password: the one set in the NEW_ADMIN_PASSWORD secret'
      : '== password: random and unknown; use "Forgot Password" on the dashboard to set one',
  )
  await mongoose.disconnect()
}

run().catch(async err => {
  console.error('Failed:', err.message)
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
