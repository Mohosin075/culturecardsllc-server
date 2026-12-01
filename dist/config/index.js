"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
var _a, _b;
Object.defineProperty(exports, "__esModule", { value: true });
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
const zod_1 = require("zod");
dotenv_1.default.config({ path: path_1.default.join(process.cwd(), '.env') });
const envVarsSchema = zod_1.z.object({
    IP_ADDRESS: zod_1.z.string().optional(),
    DATABASE_URL: zod_1.z.string({ required_error: 'DATABASE_URL is required' }),
    NODE_ENV: zod_1.z
        .enum(['development', 'production', 'test'])
        .default('development'),
    PORT: zod_1.z.string().default('5000'),
    BCRYPT_SALT_ROUNDS: zod_1.z.string().default('12'),
    JWT_SECRET: zod_1.z.string({ required_error: 'JWT_SECRET is required' }),
    JWT_EXPIRE_IN: zod_1.z.string().default('1d'),
    JWT_REFRESH_SECRET: zod_1.z.string({
        required_error: 'JWT_REFRESH_SECRET is required',
    }),
    JWT_REFRESH_EXPIRES_IN: zod_1.z.string().default('30d'),
    GOOGLE_CLIENT_ID: zod_1.z.string().optional(),
    GOOGLE_CLIENT_SECRET: zod_1.z.string().optional(),
    GOOGLE_CALLBACK_URL: zod_1.z.string().optional(),
    STRIPE_API_SECRET: zod_1.z.string().optional(),
    WEBHOOK_SECRET: zod_1.z.string().optional(),
    SUPER_ADMIN_NAME: zod_1.z.string().optional(),
    SUPER_ADMIN_EMAIL: zod_1.z.string().optional(),
    SUPER_ADMIN_PASSWORD: zod_1.z.string().optional(),
    CORS_ORIGINS: zod_1.z.string().optional(),
    REDIS_URL: zod_1.z.string().optional(),
});
const envVars = envVarsSchema.parse(process.env);
exports.default = {
    ip_address: envVars.IP_ADDRESS,
    database_url: envVars.DATABASE_URL,
    node_env: envVars.NODE_ENV,
    clientUrl: process.env.clientUrl,
    port: envVars.PORT,
    bcrypt_salt_rounds: envVars.BCRYPT_SALT_ROUNDS,
    firebase_service_account_base64: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64,
    server_map_api_key: process.env.SERVER_MAP_API_KEY,
    google: {
        client_id: envVars.GOOGLE_CLIENT_ID,
        client_secret: envVars.GOOGLE_CLIENT_SECRET,
        callback_url: envVars.GOOGLE_CALLBACK_URL,
    },
    aws: {
        access_key_id: process.env.AWS_ACCESS_KEY_ID,
        secret_access_key: process.env.AWS_SECRET_ACCESS_KEY,
        region: process.env.AWS_REGION,
        bucket_name: process.env.AWS_BUCKET_NAME,
    },
    stripe: {
        stripeSecretKey: envVars.STRIPE_API_SECRET,
        /** pk_ key of the same account and mode; handed to the app for PaymentSheet. */
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
        webhookSecret: envVars.WEBHOOK_SECRET,
        /**
         * Stripe signs events from connected (seller) accounts with the secret of
         * a separate "Connected accounts" endpoint. Both point at /webhook.
         */
        connectWebhookSecret: process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
        paymentSuccess: process.env.SUCCESS_URL,
    },
    shipping: {
        /** 'mock' for testing; 'shippo' is the client's choice for launch. */
        provider: (process.env.SHIPPING_PROVIDER || 'mock'),
        easypostApiKey: process.env.EASYPOST_API_KEY,
        easypostWebhookSecret: process.env.EASYPOST_WEBHOOK_SECRET,
        /** shippo_test_… while testing, shippo_live_… for real postage. */
        shippoApiToken: process.env.SHIPPO_API_TOKEN,
        /** Put in the webhook URL as ?token=… when creating it in Shippo. */
        shippoWebhookToken: process.env.SHIPPO_WEBHOOK_TOKEN,
        /** Only once Shippo support turns on HMAC signing for the account. */
        shippoWebhookSecret: process.env.SHIPPO_WEBHOOK_SECRET,
        /**
         * Shippo refuses a label whose sender has no email, and sellers' ship-from
         * addresses have none, so ARIES's own address stands in. It also keeps
         * sellers' and buyers' personal emails off the carrier's records.
         */
        contactEmail: process.env.SHIPPING_CONTACT_EMAIL ||
            ((_a = (process.env.EMAIL_FROM || '').match(/[^\s<>]+@[^\s<>]+/)) === null || _a === void 0 ? void 0 : _a[0]),
        /**
         * Where trade items go for authentication, and the sender on the labels
         * that ship them back. Address from the client (2026-11-25); the name and
         * phone are still to be confirmed, so both come from the env.
         */
        hubAddress: {
            name: process.env.ARIES_HUB_NAME || 'ARIES Authentication',
            company: process.env.ARIES_HUB_COMPANY || 'ARIES',
            street1: process.env.ARIES_HUB_STREET1 || 'PO Box 770667',
            street2: process.env.ARIES_HUB_STREET2 || undefined,
            city: process.env.ARIES_HUB_CITY || 'Orlando',
            state: process.env.ARIES_HUB_STATE || 'FL',
            zip: process.env.ARIES_HUB_ZIP || '32877',
            country: 'US',
            phone: process.env.ARIES_HUB_PHONE || undefined,
        },
    },
    agora: {
        app_id: process.env.AGORA_APP_ID,
        app_certificate: process.env.AGORA_APP_CERTIFICATE,
        web_hook_secret: process.env.AGORA_WEB_HOOK_SECRET,
    },
    jwt: {
        jwt_secret: envVars.JWT_SECRET,
        jwt_expire_in: envVars.JWT_EXPIRE_IN,
        jwt_refresh_secret: envVars.JWT_REFRESH_SECRET,
        jwt_refresh_expire_in: envVars.JWT_REFRESH_EXPIRES_IN,
        jwt_refresh_expire_long: process.env.JWT_REFRESH_EXPIRE_LONG,
        temp_jwt_secret: process.env.TEMP_JWT_SECRET,
        temp_jwt_expire_in: process.env.TEMP_JWT_EXPIRE_IN,
    },
    application_fee: process.env.APPLICATION_FEE,
    instant_transfer_fee: process.env.INSTANT_TRANSFER_FEE,
    seller: {
        /** Country the Express connected accounts are opened in. */
        connectCountry: process.env.STRIPE_CONNECT_COUNTRY || 'US',
        /** 5945 = Hobby, Toy and Game Shops — closest fit for a card marketplace. */
        connectMcc: process.env.STRIPE_CONNECT_MCC || '5945',
        /** Stripe-Version sent with POST /v2/core/accounts. */
        accountsV2ApiVersion: process.env.STRIPE_ACCOUNTS_V2_API_VERSION || '2026-11-18.preview',
        /** Stripe sends the seller here when the onboarding link has expired. */
        stripeRefreshUrl: process.env.STRIPE_CONNECT_REFRESH_URL ||
            `${process.env.SERVER_URL || 'http://localhost:5000'}/api/v1/seller/stripe/refresh`,
        /** Stripe sends the seller here once they finish the hosted form. */
        stripeReturnUrl: process.env.STRIPE_CONNECT_RETURN_URL ||
            `${process.env.SERVER_URL || 'http://localhost:5000'}/api/v1/seller/stripe/return`,
        /** Deep link used to bounce the seller back into the mobile app. */
        appReturnDeepLink: process.env.SELLER_ONBOARDING_DEEP_LINK ||
            'culturecards://seller/onboarding',
        /**
         * Section 5 of the client's spec: a seller must clear BOTH the ARIES
         * approval and Stripe's payout requirements before they can list or go
         * live. Set to 'false' only as a migration escape hatch for sellers who
         * were approved before Connect existed.
         */
        requireStripeOnboarding: (process.env.REQUIRE_STRIPE_ONBOARDING || 'true').toLowerCase() !==
            'false',
        /**
         * Accounts that may sell after ARIES approval without finishing Stripe
         * onboarding: the App Store / Play review accounts, which cannot give
         * Stripe a real identity or bank. Comma-separated emails. Their items
         * still cannot be bought (no connected account to take the money).
         */
        stripeExemptSellerEmails: (process.env.STRIPE_EXEMPT_SELLER_EMAILS || '')
            .split(',')
            .map(email => email.trim().toLowerCase())
            .filter(Boolean),
    },
    email: {
        from: process.env.EMAIL_FROM,
        resend_api_key: process.env.RESEND_API_KEY,
    },
    super_admin: {
        name: envVars.SUPER_ADMIN_NAME,
        email: envVars.SUPER_ADMIN_EMAIL,
        password: envVars.SUPER_ADMIN_PASSWORD,
    },
    cors_origins: ((_b = envVars.CORS_ORIGINS) === null || _b === void 0 ? void 0 : _b.split(',').map(origin => origin.trim())) || [],
    redis_url: envVars.REDIS_URL,
    deepLink: {
        androidPackageName: process.env.ANDROID_PACKAGE_NAME || 'com.culturecards.app',
        androidSha256Fingerprints: (() => {
            const val = process.env.ANDROID_SHA256_FINGERPRINTS;
            const defaultVal = ['14:6D:E9:31:8B:2A:42:01:42:85:69:B5:E8:EE:B2:3D:DF:25:A8:DF:BF:37:37:EB:AC:97:DF:22:98:97:8D:18'];
            if (!val)
                return defaultVal;
            try {
                const parsed = JSON.parse(val);
                return Array.isArray(parsed) ? parsed : defaultVal;
            }
            catch (e) {
                return val.split(',').map(item => item.trim().replace(/^["']|["']$/g, ''));
            }
        })(),
        iosAppId: process.env.IOS_APP_ID || '9JA6B9Q855.com.culturecards.app',
    },
};
