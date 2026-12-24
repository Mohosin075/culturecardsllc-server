import { StatusCodes } from 'http-status-codes'
import { ILoginData } from '../../../interfaces/auth'
import ApiError from '../../../errors/ApiError'
import { USER_ROLES, USER_STATUS } from '../../../enum/user'
import { User } from '../user/user.model'
import { AuthHelper } from './auth.helper'
import { generateOtp } from '../../../utils/crypto'
import { IAuthResponse } from './auth.interface'
import { IUser } from '../user/user.interface'
import { emailTemplate } from '../../../shared/emailTemplate'
import { emailHelper } from '../../../helpers/emailHelper'
// import { emailQueue } from '../../../helpers/bull-mq-producer'

const ADMIN_MAX_WRONG_PASSWORDS = 5
const ADMIN_LOCK_MS = 10 * 60 * 1000

export const isAdminAccount = (user: Pick<IUser, 'roles'>): boolean =>
  (user.roles || []).some(
    role => role === USER_ROLES.ADMIN || role === USER_ROLES.SUPER_ADMIN,
  )

/** Refuses an admin sign-in while the account is locked. */
export const assertAdminNotLocked = (user: IUser): void => {
  const until = user.authentication?.restrictionLeftAt
  if (!until || new Date() >= new Date(until)) return
  const minutes = Math.ceil((new Date(until).getTime() - Date.now()) / 60000)
  throw new ApiError(
    StatusCodes.TOO_MANY_REQUESTS,
    `Too many incorrect password attempts. Try again in ${minutes} minutes.`,
  )
}

/** Counts a wrong admin password; every fifth one locks sign-in for 10 minutes. */
export const recordWrongAdminPassword = async (user: IUser): Promise<void> => {
  const updated = await User.findByIdAndUpdate(
    user._id,
    { $inc: { 'authentication.wrongLoginAttempts': 1 } },
    { new: true },
  ).select('+authentication.wrongLoginAttempts')
  const attempts = updated?.authentication?.wrongLoginAttempts || 0
  if (attempts < ADMIN_MAX_WRONG_PASSWORDS) return
  await User.findByIdAndUpdate(user._id, {
    $set: {
      'authentication.restrictionLeftAt': new Date(Date.now() + ADMIN_LOCK_MS),
      'authentication.wrongLoginAttempts': 0,
    },
  })
}

const handleLoginLogic = async (
  payload: ILoginData,
  isUserExist: IUser,
): Promise<IAuthResponse> => {
  const { verified, status, password } = isUserExist
  // Customers are never locked out for wrong passwords; admin accounts are.
  const isAdmin = isAdminAccount(isUserExist)

  if (!verified) {
    //send otp to user

    const otp = generateOtp()
    const otpExpiresIn = new Date(Date.now() + 5 * 60 * 1000)

    const authentication = {
      email: payload.email,
      oneTimeCode: otp,
      expiresAt: otpExpiresIn,
      latestRequestAt: new Date(),
      authType: 'createAccount',
    }

    await User.findByIdAndUpdate(isUserExist._id, {
      $set: {
        authentication,
      },
    })

    const otpTemplate = emailTemplate.createAccount({
      name: isUserExist.name!,
      email: isUserExist.email!,
      otp,
    })

    emailHelper.sendEmail(otpTemplate)

    // emailQueue.add('emails', otpTemplate)

    return authResponse(
      StatusCodes.PROXY_AUTHENTICATION_REQUIRED,
      `An OTP has been sent to your ${payload.email}. Please verify.`,
    )
  }

  if (status === USER_STATUS.DELETED) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'No account found with this email',
    )
  }

  if (isAdmin) assertAdminNotLocked(isUserExist)

  const isPasswordMatched = await User.isPasswordMatched(
    payload.password,
    password,
  )

  if (!isPasswordMatched) {
    if (isAdmin) await recordWrongAdminPassword(isUserExist)
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Incorrect password, please try again.',
    )
  }

  await User.findByIdAndUpdate(isUserExist._id, {
    $set: {
      status: USER_STATUS.ACTIVE,
      deviceToken: payload.deviceToken,
      'authentication.restrictionLeftAt': null,
      'authentication.wrongLoginAttempts': 0,
    },
  })
  const rememberMe = payload.rememberMe || false

  const tokens = AuthHelper.createToken(
    isUserExist._id,
    isUserExist.activeRole,
    isUserExist.name!,
    isUserExist.email!,
    payload.deviceToken,
    rememberMe,
  )

  return authResponse(
    StatusCodes.OK,
    `Welcome back ${isUserExist.name}`,
    isUserExist.activeRole,
    tokens.accessToken,
    tokens.refreshToken,
  )
}

export const AuthCommonServices = {
  handleLoginLogic,
}

export const authResponse = (
  status: number,
  message: string,
  role?: string,
  accessToken?: string,
  refreshToken?: string,
  token?: string,
  userId?: string,
): IAuthResponse => {
  return {
    status,
    message,
    ...(role && { role }),
    ...(role && { activeRole: role }),
    ...(accessToken && { accessToken }),
    ...(refreshToken && { refreshToken }),
    ...(token && { token }),
    ...(userId && { userId }),
  }
}
