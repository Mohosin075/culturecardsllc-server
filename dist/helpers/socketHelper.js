"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.socketHelper = void 0;
const colors_1 = __importDefault(require("colors"));
const user_model_1 = require("../app/modules/user/user.model");
const auction_model_1 = require("../app/modules/auction/auction.model");
const auction_service_1 = require("../app/modules/auction/auction.service");
const jwtHelper_1 = require("./jwtHelper");
const config_1 = __importDefault(require("../config"));
const mongoose_1 = require("mongoose");
/**
 * Verify the JWT sent in the socket handshake (auth.token, query.token or
 * Authorization header) and return the user id, or null if absent/invalid.
 */
const resolveSocketUserId = (socket) => {
    var _a, _b;
    const raw = ((_a = socket.handshake.auth) === null || _a === void 0 ? void 0 : _a.token) ||
        ((_b = socket.handshake.query) === null || _b === void 0 ? void 0 : _b.token) ||
        socket.handshake.headers.authorization;
    if (!raw || typeof raw !== 'string')
        return null;
    const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw;
    try {
        const payload = jwtHelper_1.jwtHelper.verifyToken(token, config_1.default.jwt.jwt_secret);
        const id = payload.userId || payload.authId;
        return id ? String(id) : null;
    }
    catch (_c) {
        return null;
    }
};
/**
 * How long the server waits for a host to come back before it ends their show.
 *
 * A socket drops for all sorts of harmless reasons — the phone switches from
 * wifi to mobile data, the screen locks, the app goes to the background for a
 * moment. Ending the show on the first dropped socket kicks every viewer out
 * over a blip the host never even noticed, so the end is deferred until the
 * host has really stayed away.
 */
const HOST_DISCONNECT_GRACE_MS = 90000;
/** Streams waiting to see whether their host comes back. */
const pendingHostStreamEnd = new Map();
const cancelHostStreamEnd = (streamId) => {
    const timer = pendingHostStreamEnd.get(streamId);
    if (timer) {
        clearTimeout(timer);
        pendingHostStreamEnd.delete(streamId);
        console.log(colors_1.default.green(`Host returned to stream ${streamId}; it stays live.`));
    }
};
const scheduleHostStreamEnd = (io, streamId) => {
    if (pendingHostStreamEnd.has(streamId))
        return;
    const timer = setTimeout(async () => {
        pendingHostStreamEnd.delete(streamId);
        try {
            // The host may have come back on a different socket while we waited.
            const sockets = await io.in(`stream:${streamId}`).fetchSockets();
            const hostIsBack = sockets.some(s => { var _a; return ((_a = s.data) === null || _a === void 0 ? void 0 : _a.hostedStreamId) === streamId; });
            if (hostIsBack)
                return;
            const liveDoc = await auction_model_1.LiveStream.findOne({ _id: streamId, status: 'live' });
            if (!liveDoc)
                return; // already ended, by the host or an admin
            liveDoc.status = 'ended';
            liveDoc.endedAt = new Date();
            await liveDoc.save();
            io.to(`stream:${streamId}`).emit('stream-ended', {
                streamId,
                status: 'ended',
            });
            console.log(colors_1.default.red(`Host never returned: ended stream ${streamId}.`));
        }
        catch (err) {
            console.error(colors_1.default.red('Failed to end a stream after the host grace window:'), err === null || err === void 0 ? void 0 : err.message);
        }
    }, HOST_DISCONNECT_GRACE_MS);
    pendingHostStreamEnd.set(streamId, timer);
    console.log(colors_1.default.yellow(`Host left stream ${streamId}; waiting ${HOST_DISCONNECT_GRACE_MS / 1000}s for a reconnect.`));
};
/**
 * Publish the viewer count, counting the sockets actually in the room.
 *
 * The count used to be a running total in the database, nudged up and down on
 * every join and leave. One missed event — a server restart, a socket the
 * adapter never reported — and the number drifted away from reality for the
 * rest of the show. Counting the room is self-correcting instead.
 */
const syncViewerCount = async (io, streamId) => {
    var _a, _b, _c;
    const streamRoom = `stream:${streamId}`;
    let viewersCount;
    try {
        const sockets = await io.in(streamRoom).fetchSockets();
        viewersCount = sockets.length;
    }
    catch (_d) {
        viewersCount = (_b = (_a = io.sockets.adapter.rooms.get(streamRoom)) === null || _a === void 0 ? void 0 : _a.size) !== null && _b !== void 0 ? _b : 0;
    }
    const updated = await auction_model_1.LiveStream.findByIdAndUpdate(streamId, { $set: { viewersCount } }, { new: true, projection: { totalJoined: 1 } }).lean();
    const totalJoined = (_c = updated === null || updated === void 0 ? void 0 : updated.totalJoined) !== null && _c !== void 0 ? _c : 0;
    io.to(streamRoom).emit('viewer-count-update', { streamId, viewersCount, totalJoined });
    return viewersCount;
};
const socket = (io) => {
    io.on('connection', async (socket) => {
        console.log(colors_1.default.blue('A user connected:'), socket.id);
        // Security: identity comes ONLY from a verified JWT in the handshake.
        // Unauthenticated sockets may still connect (e.g. to watch), but they have
        // no userId, so every privileged event below rejects them.
        const authenticatedUserId = resolveSocketUserId(socket);
        if (authenticatedUserId) {
            ;
            socket.userId = authenticatedUserId;
            socket.data.userId = authenticatedUserId; // survives fetchSockets() across Redis nodes
            socket.join(authenticatedUserId);
            // Not awaited: the event handlers below must be registered straight
            // away, or a "join-stream" sent right after connecting is dropped.
            user_model_1.User.findByIdAndUpdate(authenticatedUserId, {
                isOnline: true,
                lastActive: new Date(),
            }).catch(err => {
                console.error(colors_1.default.red('Failed to mark user online:'), err);
            });
        }
        // 1. Notification room registration (kept for backwards compatibility).
        // The client-sent id is ignored unless it matches the verified token.
        socket.on('join-notification', async (userId) => {
            const verifiedId = socket.userId;
            if (!verifiedId || (userId && String(userId) !== String(verifiedId))) {
                socket.emit('socket_error', {
                    statusCode: 401,
                    error: 'Unauthorized',
                    message: 'Valid access token required to join notifications.',
                });
                return;
            }
            socket.join(verifiedId);
        });
        // 2. Room subscriptions & live viewer tracking
        socket.on('join-stream', async (data) => {
            const { streamId, userId } = data;
            if (streamId) {
                const streamRoom = `stream:${streamId}`;
                // Re-joins (e.g. after a reconnect) must not inflate the viewer count.
                if (socket.rooms.has(streamRoom))
                    return;
                socket.join(streamRoom);
                console.log(colors_1.default.green(`User ${socket.id} joined stream room: ${streamId}`));
                const stream = await auction_model_1.LiveStream.findById(streamId);
                if (stream) {
                    if (socket.userId && stream.sellerId.toString() === socket.userId) {
                        ;
                        socket.isStreamHost = true;
                        socket.hostedStreamId = streamId;
                        // Mirrored onto socket.data so fetchSockets() can see it, which
                        // is how the grace window checks whether the host is back.
                        socket.data.hostedStreamId = streamId;
                        cancelHostStreamEnd(streamId);
                    }
                }
                // Count each signed-in viewer once per show, however often they
                // rejoin, so the host sees how many people have joined in total.
                const joinerId = socket.userId;
                if (stream &&
                    joinerId &&
                    mongoose_1.Types.ObjectId.isValid(joinerId) &&
                    stream.sellerId.toString() !== joinerId) {
                    try {
                        await auction_model_1.LiveStream.updateOne({ _id: streamId, joinedUserIds: { $ne: joinerId } }, { $addToSet: { joinedUserIds: joinerId }, $inc: { totalJoined: 1 } });
                    }
                    catch (err) {
                        console.error(colors_1.default.red('totalJoined update error:'), err === null || err === void 0 ? void 0 : err.message);
                    }
                }
                await syncViewerCount(io, streamId);
                socket.activeStreamId = streamId;
                // Only trust the verified socket identity, never the client-sent userId
                if (socket.userId) {
                    socket.streamUserId = socket.userId;
                }
                // Catch the newcomer up on the conversation: the last 50 comments.
                try {
                    const withChat = await auction_model_1.LiveStream.findById(streamId)
                        .select({ chatMessages: { $slice: -50 } })
                        .lean();
                    const recent = (withChat === null || withChat === void 0 ? void 0 : withChat.chatMessages) || [];
                    if (recent.length) {
                        const ids = [...new Set(recent.map(m => { var _a; return (_a = m.userId) === null || _a === void 0 ? void 0 : _a.toString(); }).filter(Boolean))];
                        const people = await user_model_1.User.find({ _id: { $in: ids } }).select('image photo').lean();
                        const photo = new Map(people.map((p) => [p._id.toString(), p.image || p.photo || '']));
                        const me = socket.userId;
                        socket.emit('chat-history', {
                            streamId,
                            messages: recent.map(m => {
                                var _a, _b, _c;
                                return ({
                                    messageId: (_a = m._id) === null || _a === void 0 ? void 0 : _a.toString(),
                                    user: {
                                        _id: ((_b = m.userId) === null || _b === void 0 ? void 0 : _b.toString()) || '',
                                        name: m.user,
                                        image: photo.get((_c = m.userId) === null || _c === void 0 ? void 0 : _c.toString()) || '',
                                    },
                                    message: m.message,
                                    likes: (m.likedBy || []).length,
                                    likedByMe: !!me && (m.likedBy || []).some((u) => u.toString() === me),
                                    timestamp: m.timestamp,
                                });
                            }),
                        });
                    }
                }
                catch (err) {
                    console.error(colors_1.default.red('chat-history error:'), err === null || err === void 0 ? void 0 : err.message);
                }
                // Tell this viewer whether they already liked the show (one like per user).
                const uid = socket.userId;
                if (stream && uid && mongoose_1.Types.ObjectId.isValid(uid)) {
                    const liked = !!(await auction_model_1.LiveStream.exists({ _id: streamId, likedBy: uid }));
                    socket.emit('stream-like-state', { streamId, liked, likesCount: stream.likesCount });
                }
            }
        });
        socket.on('leave-stream', async (data) => {
            const streamId = typeof data === 'string' ? data : data === null || data === void 0 ? void 0 : data.streamId;
            if (streamId) {
                const streamRoom = `stream:${streamId}`;
                socket.leave(streamRoom);
                console.log(colors_1.default.yellow(`User ${socket.id} left stream room: ${streamId}`));
                await syncViewerCount(io, streamId);
                if (socket.isStreamHost && socket.hostedStreamId === streamId) {
                    // Give the host a moment to come back rather than ending the show
                    // under everyone watching. An explicit "End & Exit" goes through the
                    // status endpoint, so that still ends the stream straight away.
                    scheduleHostStreamEnd(io, streamId);
                }
                ;
                socket.activeStreamId = null;
            }
        });
        // 3. High-Concurrency Bidding Logic with Race-Condition Protection
        socket.on('place-bid', async (data) => {
            const { streamId, auctionItemId, bidAmount } = data;
            // Security: ALWAYS use the authenticated socket userId — never trust client-provided bidderId
            const authenticatedBidderId = socket.userId;
            try {
                if (!auctionItemId || !bidAmount) {
                    socket.emit('bid-error', {
                        message: 'Missing required bid parameters.',
                    });
                    return;
                }
                if (!authenticatedBidderId) {
                    socket.emit('bid-error', {
                        message: 'Unauthorized: Please join the notification room first (join-notification).',
                    });
                    return;
                }
                // Call the secure service that uses Mongoose lock validators and anti-sniping timers
                const updatedAuction = await auction_service_1.AuctionServices.placeBidSecure(auctionItemId, authenticatedBidderId, bidAmount);
                // Fetch bidder profile for display name in feed
                const bidderInfo = await user_model_1.User.findById(authenticatedBidderId).select('name fullName email image photo');
                // Broadcast updated auction item to stream room
                io.to(`stream:${streamId}`).emit('new-bid', {
                    streamId,
                    auctionItemId,
                    currentBid: updatedAuction.currentBid,
                    highestBidder: bidderInfo,
                    endsAt: updatedAuction.endsAt,
                });
                console.log(colors_1.default.green(`Bid placed successfully: $${bidAmount} by User:${authenticatedBidderId}`));
            }
            catch (err) {
                console.error(colors_1.default.red('Bidding error:'), err.message);
                socket.emit('bid-error', {
                    auctionItemId,
                    message: err.message || 'Bid rejected due to concurrency collision.',
                });
            }
        });
        // 4. Live Chat Overlay (comments) — server is the single source of truth.
        socket.on('stream-chat', async (data) => {
            var _a;
            try {
                const streamId = data === null || data === void 0 ? void 0 : data.streamId;
                const authenticatedUserId = socket.userId;
                const message = ((_a = data === null || data === void 0 ? void 0 : data.message) !== null && _a !== void 0 ? _a : '').toString().trim().slice(0, 300);
                if (!authenticatedUserId || !message || !streamId || !mongoose_1.Types.ObjectId.isValid(streamId))
                    return;
                // Basic anti-spam: max ~2 comments per second per socket
                const now = Date.now();
                const last = socket.lastChatAt || 0;
                if (now - last < 450) {
                    socket.emit('stream-chat-error', { clientId: data === null || data === void 0 ? void 0 : data.clientId, message: 'You are sending messages too fast.' });
                    return;
                }
                ;
                socket.lastChatAt = now;
                const userInfo = await user_model_1.User.findById(authenticatedUserId).select('name fullName image photo');
                const displayName = (userInfo === null || userInfo === void 0 ? void 0 : userInfo.fullName) || (userInfo === null || userInfo === void 0 ? void 0 : userInfo.name) || 'User';
                const messageId = new mongoose_1.Types.ObjectId();
                const timestamp = new Date();
                const updated = await auction_model_1.LiveStream.findOneAndUpdate({ _id: streamId, status: { $in: ['live', 'scheduled'] } }, {
                    $push: {
                        chatMessages: {
                            _id: messageId,
                            user: displayName,
                            userId: new mongoose_1.Types.ObjectId(authenticatedUserId),
                            message,
                            timestamp,
                            likedBy: [],
                        },
                    },
                }, { projection: { _id: 1 } });
                if (!updated) {
                    socket.emit('stream-chat-error', { clientId: data === null || data === void 0 ? void 0 : data.clientId, message: 'This show has ended.' });
                    return;
                }
                io.to(`stream:${streamId}`).emit('new-chat-message', {
                    streamId,
                    messageId: messageId.toString(),
                    clientId: data === null || data === void 0 ? void 0 : data.clientId,
                    user: {
                        _id: authenticatedUserId,
                        name: displayName,
                        image: (userInfo === null || userInfo === void 0 ? void 0 : userInfo.image) || (userInfo === null || userInfo === void 0 ? void 0 : userInfo.photo) || '',
                    },
                    message,
                    likes: 0,
                    timestamp,
                });
            }
            catch (err) {
                console.error(colors_1.default.red('stream-chat error:'), err === null || err === void 0 ? void 0 : err.message);
            }
        });
        // 4b. Like / unlike a comment (toggle, atomic, one like per user)
        socket.on('stream-chat-like', async (data) => {
            var _a;
            try {
                const authenticatedUserId = socket.userId;
                const { streamId, messageId } = data || {};
                if (!authenticatedUserId || !mongoose_1.Types.ObjectId.isValid(streamId) || !mongoose_1.Types.ObjectId.isValid(messageId))
                    return;
                const uid = new mongoose_1.Types.ObjectId(authenticatedUserId);
                const mid = new mongoose_1.Types.ObjectId(messageId);
                // Try to add the like; if the user already liked it, remove it instead.
                let liked = true;
                let doc = await auction_model_1.LiveStream.findOneAndUpdate({ _id: streamId, chatMessages: { $elemMatch: { _id: mid, likedBy: { $ne: uid } } } }, { $addToSet: { 'chatMessages.$.likedBy': uid } }, { new: true, projection: { chatMessages: { $elemMatch: { _id: mid } } } });
                if (!doc) {
                    liked = false;
                    doc = await auction_model_1.LiveStream.findOneAndUpdate({ _id: streamId, 'chatMessages._id': mid }, { $pull: { 'chatMessages.$.likedBy': uid } }, { new: true, projection: { chatMessages: { $elemMatch: { _id: mid } } } });
                }
                const msg = (_a = doc === null || doc === void 0 ? void 0 : doc.chatMessages) === null || _a === void 0 ? void 0 : _a[0];
                if (!msg)
                    return;
                io.to(`stream:${streamId}`).emit('chat-message-liked', {
                    streamId,
                    messageId,
                    likes: (msg.likedBy || []).length,
                    userId: authenticatedUserId,
                    liked,
                });
            }
            catch (err) {
                console.error(colors_1.default.red('stream-chat-like error:'), err === null || err === void 0 ? void 0 : err.message);
            }
        });
        // 5. Live Reactions Count
        socket.on('stream-reaction', async (data) => {
            var _a;
            const { streamId, reactionType } = data || {};
            if (!streamId || !mongoose_1.Types.ObjectId.isValid(streamId))
                return;
            // Clients batch taps (~1/sec). Cap each batch and rate-limit per socket
            // so a modified client can't flood the DB or the room.
            const now = Date.now();
            const last = socket.lastReactionAt || 0;
            if (now - last < 500)
                return;
            socket.lastReactionAt = now;
            const type = reactionType || 'heart';
            const uid = socket.userId;
            try {
                if (type === 'heart') {
                    // A like counts once per signed-in user per show.
                    if (!uid || !mongoose_1.Types.ObjectId.isValid(uid))
                        return;
                    const stream = await auction_model_1.LiveStream.findOneAndUpdate({ _id: streamId, status: 'live', likedBy: { $ne: uid } }, { $addToSet: { likedBy: uid }, $inc: { likesCount: 1 } }, { new: true, projection: { likesCount: 1 } });
                    if (!stream) {
                        // Already liked (or the show is over): just confirm the state.
                        const current = await auction_model_1.LiveStream.findById(streamId).select('likesCount').lean();
                        socket.emit('stream-like-state', {
                            streamId,
                            liked: true,
                            likesCount: (_a = current === null || current === void 0 ? void 0 : current.likesCount) !== null && _a !== void 0 ? _a : 0,
                        });
                        return;
                    }
                    io.to(`stream:${streamId}`).emit('new-reaction', {
                        streamId,
                        reactionType: 'heart',
                        count: 1,
                        fromUserId: uid,
                        likesCount: stream.likesCount,
                    });
                    return;
                }
                // Other emoji reactions are just animations; they don't change the like count.
                io.to(`stream:${streamId}`).emit('new-reaction', {
                    streamId,
                    reactionType: type,
                    count: 1,
                    fromUserId: uid || null,
                });
            }
            catch (err) {
                console.error(colors_1.default.red('stream-reaction error:'), err);
            }
        });
        // 6. Seller-controlled Spin Wheel Drop Calculation
        // Legacy random-prize spin (hardcoded prizes + global giveaway draw) is
        // disabled: it awarded prizes the seller never entered and marked random
        // platform giveaway participants as winners. The app uses the REST
        // spin-wheel endpoint, which spins the seller's own entries.
        socket.on('trigger-spin', () => {
            socket.emit('spin-error', {
                message: 'Please use the Spin Wheel in the latest app version.',
            });
        });
        // 6b. Seller-controlled Attach Spin Wheel Prize to Order
        socket.on('attach-spin-prize', async (data) => {
            const { streamId, itemName, buyerId, auctionItemId } = data;
            const authenticatedSellerId = socket.userId;
            try {
                if (!authenticatedSellerId) {
                    socket.emit('spin-error', { message: 'Unauthorized: Not authenticated.' });
                    return;
                }
                if (!streamId || !itemName) {
                    socket.emit('spin-error', { message: 'Missing streamId or itemName.' });
                    return;
                }
                await auction_service_1.AuctionServices.attachSpinWheelPrize(streamId, authenticatedSellerId, {
                    itemName,
                    buyerId,
                    auctionItemId,
                });
            }
            catch (err) {
                socket.emit('spin-error', {
                    message: err.message || 'Failed to attach spin prize.',
                });
            }
        });
        // 6c. Seller-controlled Run Item Giveaway
        socket.on('run-giveaway-item', async (data) => {
            const { streamId, itemTitle, productId, itemImage } = data;
            const authenticatedSellerId = socket.userId;
            try {
                if (!authenticatedSellerId) {
                    socket.emit('giveaway-error', { message: 'Unauthorized: Not authenticated.' });
                    return;
                }
                if (!streamId || !itemTitle) {
                    socket.emit('giveaway-error', { message: 'Missing streamId or itemTitle.' });
                    return;
                }
                await auction_service_1.AuctionServices.runStreamGiveawayItem(streamId, authenticatedSellerId, {
                    itemTitle,
                    productId,
                    itemImage,
                });
            }
            catch (err) {
                socket.emit('giveaway-error', {
                    message: err.message || 'Failed to run item giveaway.',
                });
            }
        });
        // 7. Seller-controlled Live Stream termination
        socket.on('end-stream', async (data) => {
            const { streamId } = data;
            // Security: use authenticated socket userId — never trust client-provided sellerId
            const authenticatedSellerId = socket.userId;
            try {
                if (!streamId) {
                    socket.emit('stream-error', {
                        message: 'Missing required parameter: streamId.',
                    });
                    return;
                }
                if (!authenticatedSellerId) {
                    socket.emit('stream-error', { message: 'Unauthorized: Not authenticated.' });
                    return;
                }
                const stream = await auction_model_1.LiveStream.findById(streamId);
                if (!stream) {
                    socket.emit('stream-error', { message: 'Stream session not found.' });
                    return;
                }
                // Authorize: Only the stream host can end the stream
                if (stream.sellerId.toString() !== authenticatedSellerId) {
                    socket.emit('stream-error', {
                        message: 'Unauthorized: Only the stream host can end the stream.',
                    });
                    return;
                }
                stream.status = 'ended';
                stream.endedAt = new Date();
                await stream.save();
                // Broadcast stream closure to all clients in the room
                io.to(`stream:${streamId}`).emit('stream-ended', {
                    streamId,
                    status: 'ended',
                });
                // Settle any auction still open in this show.
                auction_service_1.AuctionServices.closeOpenAuctions({ streamId }).catch(err => console.error('Failed to close open auctions for ended stream:', err));
                console.log(colors_1.default.red(`Live Stream ${streamId} terminated by host seller ${authenticatedSellerId}`));
            }
            catch (err) {
                socket.emit('stream-error', {
                    message: err.message || 'Failed to end stream session.',
                });
            }
        });
        // Handle Disconnections
        socket.on('disconnect', async () => {
            console.log(colors_1.default.red('A user disconnected:'), socket.id);
            // Update online status
            const userId = socket.userId;
            if (userId) {
                await user_model_1.User.findByIdAndUpdate(userId, {
                    isOnline: false,
                    lastActive: new Date(),
                });
            }
            // Republish the viewer count if they left a stream room unexpectedly
            const streamId = socket.activeStreamId;
            if (streamId) {
                await syncViewerCount(io, streamId);
            }
            if (socket.isStreamHost && socket.hostedStreamId) {
                // A dropped socket is not the same as a host who meant to stop. Wait
                // out the grace window; if they reconnect, the show never flinched.
                scheduleHostStreamEnd(io, socket.hostedStreamId);
            }
        });
    });
};
exports.socketHelper = { socket };
