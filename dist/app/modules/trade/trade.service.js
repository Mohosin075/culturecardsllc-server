"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TradeServices = exports.MAX_ITEMS_PER_SIDE = void 0;
const http_status_codes_1 = require("http-status-codes");
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const trade_model_1 = require("./trade.model");
const product_model_1 = require("../product/product.model");
const message_model_1 = require("../message/message.model");
const chat_model_1 = require("../chat/chat.model");
const mongoose_1 = require("mongoose");
const server_1 = require("../../../server");
const pushnotificationHelper_1 = require("../../../helpers/pushnotificationHelper");
const user_model_1 = require("../user/user.model");
const tradeSettlement_service_1 = require("./tradeSettlement.service");
const tradeFulfillment_service_1 = require("./tradeFulfillment.service");
const tradeCode_1 = require("./tradeCode");
const user_1 = require("../../../enum/user");
/** A trade can include several items per side (client #11). */
exports.MAX_ITEMS_PER_SIDE = 10;
const uniqueIds = (...lists) => {
    const out = new Set();
    for (const list of lists) {
        for (const id of Array.isArray(list) ? list : [list]) {
            if (id)
                out.add(String(id));
        }
    }
    return [...out];
};
const titles = (products) => products.map(p => p.title || 'item').join(', ');
const createTradeOffer = async (payload) => {
    const { senderId, receiverId } = payload;
    if (String(senderId) === String(receiverId)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'You cannot trade with yourself.');
    }
    // Check if either user has blocked the other
    const isBlocked = await user_model_1.User.findOne({
        _id: { $in: [senderId, receiverId] },
        blockedUsers: { $in: [senderId, receiverId] },
    });
    if (isBlocked) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'Cannot trade with this user due to block restrictions.');
    }
    const senderIds = uniqueIds(payload.senderProductIds, payload.senderProductId);
    const receiverIds = uniqueIds(payload.receiverProductIds, payload.receiverProductId);
    if (!receiverIds.length) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Choose at least one item you want.');
    }
    if (senderIds.length > exports.MAX_ITEMS_PER_SIDE || receiverIds.length > exports.MAX_ITEMS_PER_SIDE) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `A trade can include up to ${exports.MAX_ITEMS_PER_SIDE} items per side.`);
    }
    const senderProducts = senderIds.length
        ? await product_model_1.Product.find({ _id: { $in: senderIds } })
        : [];
    if (senderProducts.length !== senderIds.length) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'One of your offered items was not found.');
    }
    for (const p of senderProducts) {
        if (String(p.sellerId) !== String(senderId)) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, `"${p.title}" is not yours to offer.`);
        }
        if (!p.allowTrade) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `"${p.title}" is not marked for trade.`);
        }
        if (p.status !== 'active') {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `"${p.title}" is not currently active.`);
        }
    }
    if (!senderProducts.length && (!payload.cashSupplement || payload.cashSupplement <= 0)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'A cash offer must specify a positive cash amount.');
    }
    const receiverProducts = await product_model_1.Product.find({ _id: { $in: receiverIds } });
    if (receiverProducts.length !== receiverIds.length) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Target product not found.');
    }
    for (const p of receiverProducts) {
        if (String(p.sellerId) !== String(receiverId)) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `"${p.title}" does not belong to this trader.`);
        }
        if (!(p.allowTrade || p.allowOffers)) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `"${p.title}" is not configured to allow trading or custom offers.`);
        }
        if (p.status !== 'active') {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `"${p.title}" is not currently active.`);
        }
    }
    // Minimum offer applies when one item is asked for.
    const target = receiverProducts[0];
    if (receiverProducts.length === 1 && target.allowOffers && target.minOfferAmount > 0) {
        const totalOfferValue = senderProducts.reduce((s, p) => s + Number(p.estValue || 0), 0) +
            Number(payload.cashSupplement || 0);
        if (totalOfferValue < target.minOfferAmount) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, `Your offer total value ($${totalOfferValue}) is below the seller's minimum acceptable offer ($${target.minOfferAmount}).`);
        }
    }
    const offer = (await trade_model_1.TradeOffer.create({
        senderId,
        receiverId,
        senderProductIds: senderIds,
        receiverProductIds: receiverIds,
        senderProductId: senderIds[0],
        receiverProductId: receiverIds[0],
        cashSupplement: Number(payload.cashSupplement || 0),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        status: 'pending',
        escrowStatus: 'pending',
    }));
    const summary = senderProducts.length
        ? `${titles(senderProducts)} for ${titles(receiverProducts)}`
        : `$${payload.cashSupplement} cash for ${titles(receiverProducts)}`;
    // Notify receiver via push notification and socket
    const receiverUser = await user_model_1.User.findById(receiverId);
    if (receiverUser === null || receiverUser === void 0 ? void 0 : receiverUser.deviceToken) {
        (0, pushnotificationHelper_1.sendPushNotification)(receiverUser.deviceToken, 'New Offer Received 🎁', `You received an offer: ${summary}.`, { type: 'NEW_TRADE_OFFER', tradeOfferId: offer._id.toString() }).catch(err => console.error('Push error:', err));
    }
    const socket = global.io;
    if (socket && receiverId) {
        socket.to(receiverId.toString()).emit('new_trade_offer', {
            offerId: offer._id.toString(),
            senderId: (senderId === null || senderId === void 0 ? void 0 : senderId.toString()) || '',
            receiverProductId: receiverIds[0],
        });
    }
    let chat = await chat_model_1.Chat.findOne({ participants: { $all: [senderId, receiverId] } });
    if (!chat) {
        chat = await chat_model_1.Chat.create({ participants: [senderId, receiverId] });
    }
    if (chat) {
        const createdMsg = await message_model_1.Message.create({
            chatId: chat._id,
            sender: senderId,
            text: senderProducts.length
                ? `Proposed a new trade swap offer: ${summary}.`
                : `Proposed a new cash offer of ${summary}.`,
            messageType: 'trade_proposal',
            seen: false,
            metadata: {
                tradeOfferId: offer._id.toString(),
                statusLabel: senderProducts.length ? 'NEW TRADE OFFER 🎁' : 'NEW CASH OFFER 💵',
                eta: '24 Hours Expire',
            },
        });
        await chat_model_1.Chat.findByIdAndUpdate(chat._id, { $set: { updatedAt: new Date() } });
        if (socket) {
            const populatedMsg = await message_model_1.Message.findById(createdMsg._id)
                .populate({
                path: 'metadata.tradeOfferId',
                populate: [{ path: 'senderProductId' }, { path: 'receiverProductId' }],
            })
                .lean();
            socket.emit(`getMessage::${chat._id}`, populatedMsg || createdMsg);
            if (senderId)
                socket.emit(`updateChatList::${senderId}`);
            if (receiverId)
                socket.emit(`updateChatList::${receiverId}`);
        }
    }
    return offer;
};
const getTradeOffers = async (userId, type) => {
    const query = {};
    if (type === 'sent') {
        query.senderId = new mongoose_1.Types.ObjectId(userId);
    }
    else {
        query.receiverId = new mongoose_1.Types.ObjectId(userId);
    }
    return await trade_model_1.TradeOffer.find(query)
        .select('-history')
        .sort({ createdAt: -1 })
        .populate('senderId', 'name fullName email image photo')
        .populate('receiverId', 'name fullName email image photo')
        .populate('senderProductId')
        .populate('receiverProductId')
        .populate('senderProductIds')
        .populate('receiverProductIds');
};
const isAdminRole = (role) => role === user_1.USER_ROLES.ADMIN || role === user_1.USER_ROLES.SUPER_ADMIN;
const acceptTradeOffer = async (offerId, userId, role) => {
    if (!mongoose_1.Types.ObjectId.isValid(offerId)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Offer ID');
    }
    const offer = (await trade_model_1.TradeOffer.findById(offerId));
    if (!offer) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Trade offer not found');
    }
    if (String(offer.receiverId) !== String(userId) && !isAdminRole(role)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'Only the trader who received this offer can accept it.');
    }
    if (offer.status !== 'pending') {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This offer is no longer pending.');
    }
    const rules = await tradeSettlement_service_1.TradeSettlementServices.getTradeRules();
    // Reserve every item, one at a time so a clash can be undone: if any was
    // sold or reserved meanwhile (e.g. won in a live auction), release the ones
    // already taken and refuse, so nothing is sold twice. Works with or without
    // MongoDB transactions.
    const itemIds = [...(offer.senderProductIds || []), ...(offer.receiverProductIds || [])];
    const reserved = [];
    for (const itemId of itemIds) {
        const taken = await product_model_1.Product.findOneAndUpdate({ _id: itemId, status: 'active' }, { status: 'pending' });
        if (!taken) {
            if (reserved.length) {
                await product_model_1.Product.updateMany({ _id: { $in: reserved }, status: 'pending' }, { status: 'active' });
            }
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.CONFLICT, 'One of the items in this trade is no longer available.');
        }
        reserved.push(itemId);
    }
    // Flip pending → accepted atomically, so a double tap cannot accept twice.
    const tradeCode = offer.tradeCode || (await (0, tradeCode_1.nextTradeCode)());
    const accepted = await trade_model_1.TradeOffer.findOneAndUpdate({ _id: offer._id, status: 'pending' }, {
        $set: {
            tradeCode,
            status: 'accepted',
            stage: 'awaiting_payment',
            escrowStatus: 'pending',
            acceptedAt: new Date(),
            paymentDueAt: new Date(Date.now() + rules.paymentWindowHours * 60 * 60 * 1000),
        },
        $push: {
            history: {
                at: new Date(),
                stage: 'awaiting_payment',
                message: `Accepted as trade ${tradeCode}.`,
                actorId: userId,
            },
        },
    }, { new: true });
    if (!accepted) {
        await product_model_1.Product.updateMany({ _id: { $in: reserved }, status: 'pending' }, { status: 'active' });
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This offer is no longer pending.');
    }
    Object.assign(offer, { tradeCode, status: 'accepted', stage: 'awaiting_payment' });
    let chat = await chat_model_1.Chat.findOne({
        participants: { $all: [offer.senderId, offer.receiverId] },
    });
    if (!chat) {
        chat = await chat_model_1.Chat.create({ participants: [offer.senderId, offer.receiverId] });
    }
    if (chat) {
        await message_model_1.Message.create({
            chatId: chat._id,
            sender: offer.receiverId,
            text: `Accepted the trade! Trade ${tradeCode}: both traders now pay their fees and shipping within ${rules.paymentWindowHours} hours.`,
            messageType: 'trade_proposal',
            seen: false,
            metadata: {
                tradeOfferId: offer._id.toString(),
                statusLabel: 'TRADE ACCEPTED 🤝',
            },
        });
    }
    if (server_1.io) {
        server_1.io.to(offer.senderId.toString()).emit('trade-accepted', {
            tradeOfferId: offer._id.toString(),
            tradeCode: offer.tradeCode,
            message: 'Your trade offer was accepted! 🤝',
        });
    }
    const senderUser = await user_model_1.User.findById(offer.senderId).select('deviceToken');
    if (senderUser === null || senderUser === void 0 ? void 0 : senderUser.deviceToken) {
        await (0, pushnotificationHelper_1.sendPushNotification)(senderUser.deviceToken, 'Trade Accepted 🤝', `Trade ${tradeCode} was accepted. Pay your fee and shipping to get it moving.`, { type: 'TRADE_ACCEPTED', tradeOfferId: offer._id.toString() }).catch(() => { });
    }
    return accepted;
};
const declineTradeOffer = async (offerId, userId, role) => {
    if (!mongoose_1.Types.ObjectId.isValid(offerId)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Offer ID');
    }
    const offer = (await trade_model_1.TradeOffer.findById(offerId));
    if (!offer) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Trade offer not found');
    }
    const isParticipant = [String(offer.senderId), String(offer.receiverId)].includes(String(userId));
    if (!isParticipant && !isAdminRole(role)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'You are not part of this trade.');
    }
    if (offer.status !== 'pending') {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This offer is no longer pending.');
    }
    offer.status = 'declined';
    await offer.save();
    const withdrawn = String(offer.senderId) === String(userId);
    const chat = await chat_model_1.Chat.findOne({
        participants: { $all: [offer.senderId, offer.receiverId] },
    });
    if (chat) {
        await message_model_1.Message.create({
            chatId: chat._id,
            sender: userId,
            text: withdrawn ? 'Withdrew the trade offer.' : 'Declined the trade swap offer.',
            messageType: 'trade_proposal',
            seen: false,
            metadata: {
                tradeOfferId: offer._id.toString(),
                statusLabel: withdrawn ? 'OFFER WITHDRAWN' : 'TRADE DECLINED ❌',
            },
        });
    }
    const notifyId = withdrawn ? offer.receiverId : offer.senderId;
    if (server_1.io) {
        server_1.io.to(notifyId.toString()).emit('trade-declined', {
            tradeOfferId: offer._id.toString(),
            message: withdrawn ? 'A trade offer was withdrawn.' : 'Your trade offer was declined ❌',
        });
    }
    const notifyUser = await user_model_1.User.findById(notifyId).select('deviceToken');
    if (notifyUser === null || notifyUser === void 0 ? void 0 : notifyUser.deviceToken) {
        await (0, pushnotificationHelper_1.sendPushNotification)(notifyUser.deviceToken, withdrawn ? 'Offer Withdrawn' : 'Trade Declined ❌', withdrawn ? 'A trade offer you received was withdrawn.' : 'Your trade offer was declined.', { type: 'TRADE_DECLINED', tradeOfferId: offer._id.toString() }).catch(() => { });
    }
    return offer;
};
/**
 * The app's "Complete / Pay" button on an accepted trade.
 *
 * Returns the payment this caller owes (4% + $2 + their shipping, plus any
 * cash they add) until they have paid. After that it returns the trade: the
 * items now travel through ARIES, and the trade completes when they arrive.
 */
const completeTradeOffer = async (offerId, userId) => {
    if (!mongoose_1.Types.ObjectId.isValid(offerId)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Offer ID');
    }
    const offer = (await trade_model_1.TradeOffer.findById(offerId));
    if (!offer) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Trade offer not found');
    }
    const isParticipant = [String(offer.senderId), String(offer.receiverId)].includes(String(userId));
    if (!isParticipant) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'You are not authorized to pay for this trade.');
    }
    if (offer.status !== 'accepted') {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Only accepted trade offers can be paid for.');
    }
    // Accepted before trade stages existed.
    if (!offer.stage) {
        offer.stage = 'awaiting_payment';
        offer.tradeCode = offer.tradeCode || (await (0, tradeCode_1.nextTradeCode)());
        await offer.save();
    }
    if (offer.stage === 'awaiting_payment') {
        const intent = await tradeSettlement_service_1.TradeSettlementServices.createPartyPaymentIntent(offerId, userId, tradeFulfillment_service_1.TradeFulfillment.quotePartyLabels);
        if (!('alreadyPaid' in intent))
            return intent;
        const settlement = await tradeSettlement_service_1.TradeSettlementServices.getSettlementStatus(offerId);
        if (settlement && settlement.status !== 'settled') {
            return { awaitingCounterparty: true, settlement };
        }
    }
    return tradeFulfillment_service_1.TradeFulfillment.getTradeForUser(offerId, userId);
};
exports.TradeServices = {
    createTradeOffer,
    getSettlement: tradeSettlement_service_1.TradeSettlementServices.getSettlementStatus,
    getTradeOffers,
    acceptTradeOffer,
    declineTradeOffer,
    completeTradeOffer,
};
