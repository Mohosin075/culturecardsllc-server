"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TradeValidations = void 0;
const zod_1 = require("zod");
const objectId = (label) => zod_1.z.string().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label} format`);
const createTradeOfferSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        // senderId is injected from req.user in controller — not accepted from body
        receiverId: objectId('Receiver ID'),
        // Several items per side (client #11). The single-item fields are what
        // older app builds send; either form is accepted.
        senderProductIds: zod_1.z.array(objectId('Sender Product ID')).max(10).optional(),
        receiverProductIds: zod_1.z.array(objectId('Receiver Product ID')).max(10).optional(),
        senderProductId: objectId('Sender Product ID').optional(),
        receiverProductId: objectId('Receiver Product ID').optional(),
        cashSupplement: zod_1.z.number().optional(),
    })
        .refine(b => { var _a; return !!b.receiverProductId || !!((_a = b.receiverProductIds) === null || _a === void 0 ? void 0 : _a.length); }, {
        message: 'Receiver Product ID is required',
        path: ['receiverProductId'],
    }),
});
const party = zod_1.z.enum(['sender', 'receiver']);
const adminReceiveSchema = zod_1.z.object({
    body: zod_1.z.object({ party }),
});
const adminAuthenticateSchema = zod_1.z.object({
    body: zod_1.z.object({
        party,
        passed: zod_1.z.boolean(),
        note: zod_1.z.string().max(500).optional(),
    }),
});
const adminCancelSchema = zod_1.z.object({
    body: zod_1.z.object({
        faultParty: zod_1.z.enum(['sender', 'receiver', 'both']).optional(),
        reason: zod_1.z.string().min(3).max(300),
        dryRun: zod_1.z.boolean().optional(),
    }),
});
exports.TradeValidations = {
    createTradeOfferSchema,
    adminReceiveSchema,
    adminAuthenticateSchema,
    adminCancelSchema,
};
