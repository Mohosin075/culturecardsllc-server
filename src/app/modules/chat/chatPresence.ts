import { Types } from 'mongoose'
import { Chat } from './chat.model'
import { Message } from '../message/message.model'

/**
 * Live chat signals: "seen" ticks and the "typing…" indicator.
 *
 * Both go only to the other people in the chat, through their personal socket
 * room (every authenticated socket joins a room named after its user id), so
 * nobody outside the chat can listen in.
 */

const getIo = () => (global as any).io

/**
 * Sends a chat event only to the given users (their personal rooms).
 * Chat messages used to go out with io.emit, so any connected socket could
 * read every conversation by listening for getMessage::<chatId>.
 */
export const emitToUsers = (userIds: unknown[], event: string, payload?: unknown) => {
  const io = getIo()
  if (!io) return
  const rooms = [...new Set(userIds.filter(Boolean).map(id => String((id as any)?._id ?? id)))]
  if (rooms.length === 0) return
  if (payload === undefined) io.to(rooms).emit(event)
  else io.to(rooms).emit(event, payload)
}

/** Tells each user their own chat list changed. */
export const emitChatListChanged = (userIds: unknown[]) => {
  for (const id of new Set(userIds.filter(Boolean).map(u => String((u as any)?._id ?? u)))) {
    emitToUsers([id], `updateChatList::${id}`)
  }
}

/** The other participants of a chat, or null if the user isn't in it. */
export const otherParticipants = async (
  chatId: string,
  userId: string,
): Promise<string[] | null> => {
  if (!Types.ObjectId.isValid(chatId) || !userId) return null
  const chat = await Chat.findOne({ _id: chatId, participants: userId })
    .select('participants')
    .lean()
  if (!chat) return null
  return (chat.participants as any[])
    .map(p => String(p))
    .filter(p => p !== String(userId))
}

/**
 * Marks the other side's messages in this chat as seen by `readerId`, then
 * tells each sender right away so their ticks turn blue without a refresh.
 */
export const markChatSeen = async (chatId: string, readerId: string) => {
  const others = await otherParticipants(chatId, readerId)
  if (!others) return

  const unread = await Message.find({
    chatId,
    sender: { $ne: readerId },
    seen: false,
  })
    .select('sender')
    .lean()
  if (unread.length === 0) return

  await Message.updateMany(
    { chatId, sender: { $ne: readerId }, seen: false },
    { $set: { seen: true, delivered: true } },
  )

  const io = getIo()
  if (!io) return
  const at = new Date().toISOString()
  const senders = [...new Set(unread.map(m => String(m.sender)))]
  for (const senderId of senders) {
    io.to(senderId).emit('chat-seen', { chatId, readerId: String(readerId), at })
  }
  emitChatListChanged([...senders, readerId])
}

/**
 * When someone comes online, everything waiting for them counts as delivered.
 * Each sender gets a "chat-delivered" event so their single tick becomes two.
 */
export const markDeliveredOnConnect = async (userId: string) => {
  const chats = await Chat.find({ participants: userId }).select('_id').lean()
  if (chats.length === 0) return
  const chatIds = chats.map(c => c._id)

  const pending = await Message.find({
    chatId: { $in: chatIds },
    sender: { $ne: userId },
    delivered: { $ne: true },
    seen: false,
  })
    .select('chatId sender')
    .lean()
  if (pending.length === 0) return

  await Message.updateMany(
    { _id: { $in: pending.map(m => m._id) } },
    { $set: { delivered: true } },
  )

  const io = getIo()
  if (!io) return
  const pairs = new Set(pending.map(m => `${m.chatId}|${m.sender}`))
  for (const pair of pairs) {
    const [chatId, senderId] = pair.split('|')
    io.to(senderId).emit('chat-delivered', { chatId, receiverId: String(userId) })
  }
}

// Membership is checked once per user and chat for a few minutes, so a burst
// of typing events doesn't hit the database on every keystroke.
const memberCache = new Map<string, { others: string[]; until: number }>()
const MEMBER_TTL_MS = 5 * 60 * 1000

/** Relays "typing" / "stopped typing" to the other people in the chat. */
export const relayTyping = async (
  chatId: string,
  userId: string,
  typing: boolean,
) => {
  const key = `${chatId}:${userId}`
  let entry = memberCache.get(key)
  if (!entry || entry.until < Date.now()) {
    const others = await otherParticipants(chatId, userId)
    if (!others) return
    entry = { others, until: Date.now() + MEMBER_TTL_MS }
    memberCache.set(key, entry)
    if (memberCache.size > 5000) memberCache.clear()
  }
  const io = getIo()
  if (!io) return
  for (const other of entry.others) {
    io.to(other).emit('chat-typing', { chatId, userId: String(userId), typing })
  }
}
