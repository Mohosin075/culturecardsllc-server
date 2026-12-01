"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const cors_1 = __importDefault(require("cors"));
const express_1 = __importDefault(require("express"));
const http_status_codes_1 = require("http-status-codes");
const path_1 = __importDefault(require("path"));
const express_session_1 = __importDefault(require("express-session"));
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const passport_1 = __importDefault(require("./app/modules/auth/passport.auth/config/passport"));
const routes_1 = __importDefault(require("./routes"));
const globalErrorHandler_1 = __importDefault(require("./app/middleware/globalErrorHandler"));
const config_1 = __importDefault(require("./config"));
const webhook_1 = __importDefault(require("./webhook"));
const sendResponse_1 = __importDefault(require("./shared/sendResponse"));
const morgan_1 = __importDefault(require("morgan"));
const helmet_1 = __importDefault(require("helmet"));
const compression_1 = __importDefault(require("compression"));
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const swagger_1 = __importDefault(require("./utils/swagger"));
const deeplink_route_1 = require("./app/modules/deeplink/deeplink.route");
const legal_route_1 = require("./app/modules/public/legal.route");
const app = (0, express_1.default)();
// The API sits behind nginx on the same machine, which sets X-Forwarded-For
// and X-Forwarded-Proto. Trust that one hop so the rate limiter counts real
// client IPs (not nginx's) and secure cookies work over HTTPS.
app.set('trust proxy', 1);
// ✅ CORS MUST be first — before helmet, session, passport, everything
// This ensures preflight OPTIONS requests get correct headers
app.use((0, cors_1.default)({
    origin: (origin, callback) => {
        const allowedOrigins = config_1.default.cors_origins.length > 0
            ? config_1.default.cors_origins
            : ['http://localhost:3000'];
        // Allow requests with no origin (mobile apps, curl, etc.)
        if (!origin)
            return callback(null, true);
        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`CORS: Origin ${origin} not allowed`), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie', 'X-Requested-With', 'Cache-Control', 'Pragma', 'Accept'],
}));
// Handle preflight requests for all routes
app.options('*', (0, cors_1.default)());
// Security headers
app.use((0, helmet_1.default)());
// Gzip/Brotli payload compression (Shrinks JSON payloads by 70%-90% for ultra-fast mobile loading)
app.use((0, compression_1.default)());
// Rate limiting (Tuned for high-concurrency mobile app traffic)
const limiter = (0, express_rate_limit_1.default)({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1000, // Limit each IP to 1000 requests per windowMs
    message: 'Too many requests from this IP, please try again after 15 minutes',
    standardHeaders: true,
    legacyHeaders: false,
});
if (config_1.default.node_env !== 'development') {
    app.use('/api', limiter);
}
// ⚠️ CRITICAL: Webhook MUST be before body parsers to receive raw body
app.use(webhook_1.default);
// -------------------- Middleware --------------------
// Body parsers must come after webhook
app.use(express_1.default.json({ limit: '50mb' }));
app.use(express_1.default.urlencoded({ limit: '50mb', extended: true }));
// Session must come before passport
app.use((0, express_session_1.default)({
    secret: config_1.default.jwt.jwt_secret || 'secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: config_1.default.node_env === 'production', // true if using HTTPS
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
    },
}));
// Initialize Passport
app.use(passport_1.default.initialize());
app.use(passport_1.default.session());
// CORS is already applied at the top of the middleware stack
// Cookie parser
app.use((0, cookie_parser_1.default)());
// Logging
app.use((0, morgan_1.default)('dev'));
// -------------------- Static Files with High-Performance Cache Headers --------------------
// Cache uploaded static images in mobile/browser for 30 days to avoid re-fetching on every screen
const staticCacheOptions = {
    maxAge: '30d',
    etag: true,
    immutable: true,
};
app.use('/uploads', express_1.default.static(path_1.default.join(process.cwd(), 'uploads'), staticCacheOptions));
app.use(express_1.default.static(path_1.default.join(process.cwd(), 'uploads'), staticCacheOptions));
// -------------------- Deep Linking & Open Graph Social Previews --------------------
app.use('/', deeplink_route_1.DeepLinkRoutes);
// -------------------- Public Legal Web Routes --------------------
app.use('/', legal_route_1.LegalRoutes);
// -------------------- API Routes --------------------
app.use('/api/v1', routes_1.default);
// Swagger Documentation
(0, swagger_1.default)(app, Number(config_1.default.port));
routes_1.default.get('/status', (req, res) => {
    try {
        const healthCheck = {
            success: true,
            message: 'Server is running smoothly',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            memory: process.memoryUsage(),
            environment: config_1.default.node_env,
        };
        res.status(http_status_codes_1.StatusCodes.OK).json(healthCheck);
    }
    catch (error) {
        res.status(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR).json({
            success: false,
            message: 'Server is experiencing issues',
            error: error instanceof Error ? error.message : 'Unknown error',
        });
    }
});
// -------------------- Root Response --------------------
app.get('/', (req, res) => {
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Welcome to the Aries API CI/CD',
        data: {
            timestamp: new Date().toISOString(),
            projectName: 'Aries',
            version: '1.0.0',
        },
    });
});
// -------------------- Global Error Handler --------------------
app.use(globalErrorHandler_1.default);
// -------------------- 404 Handler --------------------
app.use((req, res) => {
    res.status(http_status_codes_1.StatusCodes.NOT_FOUND).json({
        success: false,
        message: 'The requested resource was not found on this server.',
        errorMessages: [
            {
                path: req.originalUrl,
                message: 'Endpoint does not exist',
            },
        ],
        timestamp: new Date().toISOString(),
    });
});
exports.default = app;
