import mongoose from 'mongoose'
import { IMessage } from './message.interface'
import { Message } from './message.model'
import ApiError from '../../../errors/ApiError'
import { StatusCodes } from 'http-status-codes'
import { User } from '../user/user.model'
import { Chat } from '../chat/chat.model'
import { sendPushNotification } from '../../../helpers/pushnotificationHelper'
import { emitChatListChanged, emitToUsers, markChatSeen } from '../chat/chatPresence'

const sendMessageToDB = async (
  userId: string,
  payload: any,
): Promise<IMessage> => {
  const chat = await Chat.findById(payload.chatId).populate('participants')
  if (!chat) throw new ApiError(StatusCodes.NOT_FOUND, 'Chat not found')

  // find the receiver (the participant that is NOT the sender)
  const receiver = chat.participants.find(
    (p: any) => p._id.toString() !== userId.toString(),
  )

  if (!receiver)
    throw new ApiError(StatusCodes.BAD_REQUEST, 'No receiver found')

  const receiverId = (receiver as any)._id

  // Check if either sender or receiver has blocked the other
  const isBlocked = await User.findOne({
    _id: { $in: [userId, receiverId] },
    blockedUsers: { $in: [userId, receiverId] },
  })
  if (isBlocked) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Cannot send message. One of the users has blocked the other.',
    )
  }

  const data = {
    ...payload,
    image: payload?.images ? payload.images[0] : null,
    file: payload?.documents ? payload.documents[0] : null,
    sender: userId,
    receiver: receiverId,
  }

  if (!mongoose.Types.ObjectId.isValid(data.receiver)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Receiver ID')
  }

  const sender = await User.findById(data.sender).select('name fullName')

  // Delivered straight away when the receiver has the app open somewhere;
  // otherwise it flips when they next connect (see chatPresence).
  const ioForPresence = (global as any).io
  let receiverOnline = false
  try {
    receiverOnline = ioForPresence
      ? (await ioForPresence.in(String(receiverId)).fetchSockets()).length > 0
      : false
  } catch {
    receiverOnline = false
  }

  // save to DB
  const response = await Message.create({ ...data, delivered: receiverOnline })

  // Update Chat's updatedAt to bring it to the top
  await Chat.findByIdAndUpdate(data.chatId, {
    $set: { updatedAt: new Date() },
  })

  const io = (global as any).io
  if (io) {
    emitToUsers([data?.sender, data?.receiver], `getMessage::${data?.chatId}`, response)
    emitChatListChanged([data?.sender, data?.receiver])
  }

  // Send push notification to receiver (non-blocking)
  const receiverUser = await User.findById(receiverId).select('deviceToken settings')
  if (
    receiverUser?.deviceToken &&
    receiverUser.settings?.pushNotification !== false
  ) {
    const senderName = (sender as any)?.fullName || sender?.name || 'Someone'
    const preview =
      typeof data.text === 'string' && data.text.trim().length > 0
        ? data.text.trim().slice(0, 120)
        : data.image
          ? 'Sent a photo'
          : 'Sent a message'

    sendPushNotification(
      receiverUser.deviceToken,
      senderName,
      preview,
      {
        type: 'NEW_MESSAGE',
        chatId: String(data.chatId),
        senderId: String(userId),
        senderName,
        messagePreview: preview,
      },
      undefined,
      `chat-${String(data.chatId)}`,
    ).catch(err => console.error('Failed to send chat push notification:', err))
  }

  return response
}

const getMessageFromDB = async (
  chatId: string,
  user: any,
): Promise<IMessage[]> => {
  // Opening a chat marks the other side's messages as seen and tells them live.
  await markChatSeen(String(chatId), String(user.userId))

  const messages = await Message.find({ chatId })
    .sort({ createdAt: -1 })
    .populate('sender', 'name fullName email profile role')
    .populate({
      path: 'metadata.tradeOfferId',
      populate: [
        { path: 'senderProductId' },
        { path: 'receiverProductId' },
      ],
    })
    .lean()
  return messages as any
}

export const MessageService = { sendMessageToDB, getMessageFromDB }
