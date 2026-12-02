import { StatusCodes } from 'http-status-codes'
import { Types } from 'mongoose'
import { LiveStream } from '../auction/auction.model'
import ApiError from '../../../errors/ApiError'
import { Follow } from './follow.model'
import { User } from '../user/user.model'
import { paginationHelper } from '../../../helpers/paginationHelper'
import { IPaginationOptions } from '../../../interfaces/pagination'
import { NotificationIntegration } from '../notification/notification.integration'

const toggleFollow = async (followerId: string, followingId: string, streamId?: string) => {
  if (followerId === followingId) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "You cannot follow yourself.")
  }

  const targetUser = await User.findById(followingId)
  if (!targetUser) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'User to follow not found.')
  }

  // Check if either user has blocked the other
  const isBlocked = await User.findOne({
    _id: { $in: [followerId, followingId] },
    blockedUsers: { $in: [followerId, followingId] },
  })
  if (isBlocked) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Cannot follow this user due to block restrictions.',
    )
  }

  const existingFollow = await Follow.findOne({ followerId, followingId })

  if (existingFollow) {
    // Unfollow
    await Follow.findOneAndDelete({ followerId, followingId })
    return { followed: false, message: 'Unfollowed successfully' }
  } else {
    // Follow
    await Follow.create({ followerId, followingId })
    notifyNewFollow(followerId, followingId, streamId).catch(err =>
      console.error('Failed to send follow notification:', err),
    )
    return { followed: true, message: 'Followed successfully' }
  }
}

const notifyNewFollow = async (followerId: string, followingId: string, streamId?: string) => {
  const show = streamId && Types.ObjectId.isValid(streamId)
    ? await LiveStream.findOne({ _id: streamId, sellerId: followingId, status: 'live' })
        .select('title')
        .lean()
    : null
  await NotificationIntegration.onNewFollow(
    followerId,
    followingId,
    show ? { id: String(show._id), title: show.title } : undefined,
  )
}

const getFollowers = async (userId: string, paginationOptions: IPaginationOptions) => {
  const { page, skip, limit, sortBy, sortOrder } = paginationHelper.calculatePagination(paginationOptions)

  const [followers, total] = await Promise.all([
    Follow.find({ followingId: userId })
      .skip(skip)
      .limit(limit)
      .sort({ [sortBy]: sortOrder })
      .populate('followerId', 'name fullName email image profile')
      .lean(),
    Follow.countDocuments({ followingId: userId }),
  ])

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: followers.map(f => f.followerId),
  }
}

const getFollowing = async (userId: string, paginationOptions: IPaginationOptions) => {
  const { page, skip, limit, sortBy, sortOrder } = paginationHelper.calculatePagination(paginationOptions)

  const [following, total] = await Promise.all([
    Follow.find({ followerId: userId })
      .skip(skip)
      .limit(limit)
      .sort({ [sortBy]: sortOrder })
      .populate('followingId', 'name fullName email image profile')
      .lean(),
    Follow.countDocuments({ followerId: userId }),
  ])

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: following.map(f => f.followingId),
  }
}

const getFollowStatus = async (followerId: string, followingId: string) => {
  const [following, followersCount] = await Promise.all([
    Follow.exists({ followerId, followingId }),
    Follow.countDocuments({ followingId }),
  ])
  return { following: !!following, followersCount }
}

export const FollowServices = {
  getFollowStatus,
  toggleFollow,
  getFollowers,
  getFollowing,
}
