require('dotenv').config();

const compression = require('compression');
const createError = require('http-errors');
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const logger = require('morgan');
const mongoose = require('mongoose');
const hbs = require('hbs');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const flash = require('connect-flash');

const indexRouter = require('./routes/index');
const adminRouter = require('./routes/admin');

const app = express();

// user authentication setup
const { auth } = require('express-openid-connect');
const config = {
    authRequired: false,
    auth0Logout: true,
    secret: process.env.AUTH0_SECRET,
    baseURL: process.env.AUTH0_BASE_URL,
    clientID: process.env.AUTH0_CLIENT_ID,
    issuerBaseURL: process.env.AUTH0_ISSUER_BASE_URL,
};

// db setup
mongoose
    .connect(process.env.MONGODB_URI)
    .catch((err) => console.log('error connecting to MongoDB', err));

// session setup
app.use(session({
    secret: process.env.SESSION_SECRET,
    store: MongoStore.create({ mongoUrl: process.env.MONGODB_URI }),
    resave: false,
    saveUninitialized: false
}));

// view engine setup
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'hbs');
hbs.registerPartials(__dirname + '/views/partials/');

app.use(compression());
// Record route patterns only. Raw URLs can include login codes and email addresses.
const loginPaths = new Set(['/login', '/signup', '/logout', '/callback']);
function pageFor(req) {
    if (loginPaths.has(req.path)) return req.path;
    return typeof req.route?.path === 'string' ? req.route.path : 'other';
}
app.use(logger((tokens, req, res) => [tokens.method(req, res), pageFor(req),
    tokens.status(req, res), tokens['response-time'](req, res), 'ms'].join(' ')));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
// auth router attaches /login, /logout and /callback routes to the baseURL
app.use(auth(config));
app.use(flash());

app.use('/', indexRouter);
app.use('/admin', adminRouter);

// catch 404 and forward to error handler
app.use(function (req, res, next) {
    next(createError(404));
});

// Authentication can fail before req.oidc or the session is available.
app.use(function (err, req, res, next) {
    if (res.headersSent) return next(err);
    const reference = 'VS-' + require('node:crypto').randomUUID().slice(0, 8).toUpperCase();
    const page = pageFor(req);
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    const missingEmail = err.code === 'LOGIN_EMAIL_MISSING';
    const sessionIssue = err.code === 'SESSION_UNAVAILABLE' || err.code === 'DEALER_SESSION_MISMATCH';
    const authIssue = loginPaths.has(page) || status === 401 || status === 403;
    const category = missingEmail ? 'missing_email' : sessionIssue ? 'dealer_session' :
        authIssue ? 'sign_in' : status === 404 ? 'not_found' :
        /^Mongo|^Mongoose/.test(err.name) ? 'database' : 'application';
    // Never log the exception payload, request body, cookies or identity claims here.
    console.error(JSON.stringify({event: 'vinylsteve_error', reference, page, status, category}));
    let heading = 'We couldn’t load this page';
    let guidance = 'Please return to VinylSteve and try again. If you were making a change, check My RSVPs first.';
    let retryUrl = '/', retryLabel = 'Return to VinylSteve';
    if (missingEmail) {
        heading = 'We couldn’t find an email address for this sign-in';
        guidance = 'Sign out, then log in with the same account you used to register for shows. If you already have an account, you don’t need to create another one.';
        retryUrl = '/logout'; retryLabel = 'Sign out';
    } else if (sessionIssue || authIssue) {
        heading = 'We couldn’t finish signing you in';
        guidance = 'Start again in one browser tab and allow cookies for VinylSteve. If you opened a link in an email app, try your regular browser. Use the same sign-in method you used to register.';
        retryUrl = '/login'; retryLabel = 'Try signing in again';
    } else if (status === 404) {
        heading = 'We couldn’t find that page';
        guidance = 'The link may be out of date. Return to VinylSteve to find your show or reservation.';
    } else if (page === '/my-rsvps' || page === '/home') {
        heading = page === '/my-rsvps' ? 'We couldn’t load your reservations' : 'We couldn’t load your dealer homepage';
        guidance = 'Please wait a moment and try again. You don’t need to register again or reset your password.';
        retryUrl = page; retryLabel = 'Try again';
    }
    res.set('Cache-Control', 'no-store');
    res.status(status).render('error', {title: 'VinylSteve help', heading, guidance, retryUrl, retryLabel, reference});
});

module.exports = app;
