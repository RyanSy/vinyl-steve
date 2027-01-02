const Show = require('../models/show');
const Dealer = require('../models/dealer');
// const Rsvp = require('../models/rsvp');
const bookings = require('./dealerController');
const moment = require('moment');
const helper_functions = require('../util/helperFunctions');
// const cron = require('node-cron');

// Keep the edit scope identical to the dashboard's organizer groups.
function dashboardOwners(email) {
    if (['clubmekon@gmail.com', 'recordriots@gmail.com', 'ryanb.sy@gmail.com'].includes(email))
        return ['mayfieldmouse', 'ryan sy'];
    if (['exilecds@optonline.net', 'johnbastone@optonline.net', 'recordshowmania@gmail.com'].includes(email))
        return ['john bastone'];
    return [];
}

exports.setAvailability = async (req, res, next) => {
    try {
        const owners = dashboardOwners(req.oidc.user.email);
        // A cross-site HTML form cannot send this JSON-only custom header.
        if (!owners.length || req.get('X-VinylSteve') !== 'dashboard' || !req.is('application/json'))
            return res.sendStatus(403);
        const { id } = req.params;
        const { date, available, previous, reserved, notify } = req.body || {};
        const valid = n => Number.isSafeInteger(n) && n >= 0;
        if (!/^[a-f0-9]{24}$/i.test(id) || typeof date !== 'string' ||
            !moment(date, 'YYYY-MM-DD', true).isValid() ||
            ![previous, reserved, available].every(valid) || !valid(available + reserved) ||
            available === previous || typeof notify !== 'boolean' || (notify && available < previous))
            return res.sendStatus(400);

        // Compare both figures at write time so a booking or another edit wins over a stale form.
        const show = await Show.findOneAndUpdate({
            _id: id, posted_by: { $in: owners }, rsvp: true,
            date: { $eq: date, $gte: moment().format('YYYY-MM-DD') },
            number_of_tables_for_rent: previous,
            $expr: { $eq: [{ $sum: '$dealer_rsvp_list.number_of_tables' }, reserved] }
        }, { $set: { number_of_tables_for_rent: available } }, { new: true }).lean();
        if (!show) return res.sendStatus(409);

        let message = show.name + ' (' + date + ') updated. ' + available + ' available, ' + reserved + ' reserved.';
        if (notify && show.waiting_list?.length) {
            try {
                await bookings.notifyOpening(show, available - previous);
                message += ' Waiting list notification requested.';
            } catch (err) {
                message += ' Check the waiting list. Notification could not be completed.';
            }
        }
        req.flash('messageSent', message);
        return res.json({ available });
    } catch (err) { return next(err); }
};

// Mark an existing reservation paid without initiating any payment.
// An admin must explicitly confirm this action from their own show's RSVP list.
exports.markPaid = async (req, res, next) => {
    const owners = dashboardOwners(req.oidc.user.email);
    const { id, rsvp_id: key, csrf, expected_rent, expected_tables } = req.body || {};
    const validId = value => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
    if (!owners.length || typeof csrf !== 'string' || !csrf ||
        csrf !== req.session?.manualPaymentToken) return res.sendStatus(403);
    if (!validId(id) || !validId(key) || typeof expected_rent !== 'string' ||
        typeof expected_tables !== 'string') return res.sendStatus(400);
    const PaymentEvent = require('../models/paymentEvent');
    const conflict = 'Reservation changed or could not be matched. Reopen the list and check the payment status.';
    try {
        await PaymentEvent.init();
        const result = await Show.db.transaction(async session => {
            const show = await Show.findOne({ _id: id, posted_by: { $in: owners } }).session(session).lean();
            if (!show) return 'forbidden';
            const row = show.dealer_rsvp_list.find(r => String(r._id) === key);
            if (!row) return 'conflict';
            // Repeat submissions (including a concurrent online payment) are no-ops.
            if (row.paid) return 'already';
            if (String(row.rent_due ?? '') !== expected_rent ||
                String(row.number_of_tables ?? '') !== expected_tables) return 'conflict';
            // Some dealers were added by the admin and have no portal booking.
            // If a matching portal booking exists, keep both paid flags in sync.
            const dealer = row.email ? await Dealer.findOne({ email: row.email }).session(session).lean() : null;
            const copies = dealer?.shows.filter(s => s.id === id) || [];
            if (copies.length > 1 || copies.some(s => s.paid)) return 'conflict';
            const copy = copies[0];
            if (copy && (copy.rent_due !== row.rent_due || copy.number_of_tables !== row.number_of_tables))
                return 'conflict';
            const saved = await Show.updateOne({ _id: id, posted_by: { $in: owners },
                dealer_rsvp_list: { $elemMatch: { _id: row._id, paid: { $ne: true } } }
            }, { $set: { 'dealer_rsvp_list.$.paid': true } }, { session });
            if (saved.modifiedCount !== 1) throw new Error('Manual payment reservation changed');
            if (copy) {
                const mirrored = await Dealer.updateOne({ _id: dealer._id,
                    shows: { $elemMatch: { _id: copy._id, id, paid: { $ne: true } } }
                }, { $set: { 'shows.$.paid': true } }, { session });
                if (mirrored.modifiedCount !== 1) throw new Error('Manual payment dealer copy changed');
            }
            // Transaction ensures a PAID entry only exists for a committed change.
            await PaymentEvent.create([{
                reservation: String(row._id), name: row.name, email: row.email,
                show: show.name, date: show.date, posted_by: show.posted_by,
                method: 'Manual', rent_due: Number.isFinite(row.rent_due) ? row.rent_due : undefined,
                paidAt: new Date()
            }], { session });
            return 'marked';
        });
        if (result === 'forbidden') return res.sendStatus(403);
        if (result === 'conflict') return res.status(409).send(conflict);
        req.flash('rsvpUpdated', result === 'already' ? 'This reservation was already paid.' :
            'Dealer marked paid. The confirmation was added to Recent activity.');
        return res.redirect('/admin/rsvp-list/' + id);
    } catch (err) { return next(err); }
};

// render admin dashboard
exports.render_admin_dashboard = async (req, res, next) => {
    try {
        const todaysDate = moment().format('YYYY-MM-DD');
        const name = req.oidc.user.name || '';
        // *** TODO *** find fallbak image
        const image = req.oidc.user.picture || '';
        const email = req.oidc.user.email || '';

        const activityOwners = dashboardOwners(email);
        if (!activityOwners.length) return res.status(403).send('Unauthorized');
        const shows = await Show.find({
            date: { $gte: todaysDate }, posted_by: { $in: activityOwners }
        });

        const pastShows = await Show.find({
            date: { $gte: '2024-06-01', $lte: todaysDate },
            posted_by: activityOwners[0]
        });
        const dataObject = {
            name, image, isAdmin: true,
            shows: helper_functions.sortByDateStart(helper_functions.createShowsArray(shows)),
            pastShows: helper_functions.sortByDateEnd(helper_functions.createShowsArray(pastShows)),
            messageSent: req.flash('messageSent')
        };
        const dashboard = require('./dashboard');
        if (dashboard.classic(req,res,'admin')) return res.render('admin',dataObject);
        const overview = dashboard.admin(dataObject,shows);
        overview.canViewHistory = activityOwners.includes('mayfieldmouse');
        // Browser-local read markers must not mix different admin accounts.
        overview.mobileActivityScope = require('node:crypto').createHash('sha256')
            .update(req.oidc.user.sub || email).digest('hex');
        try { Object.assign(overview, await dashboard.activity(activityOwners, req.query.activity)); }
        catch { overview.activityUnavailable = true; }
        return res.render('admin-dashboard',overview);
    } catch (err) { return next(err); }
};

// render rsvp list
exports.render_rsvp_list = async (req, res) => {
    const name = req.oidc.user.name || '';
    // *** TODO *** find fallbak image
    const image = req.oidc.user.picture || '';
    const email = req.oidc.user.email || '';

    let isAdmin = false;

    if (
        req.oidc.user.email == 'clubmekon@gmail.com' ||
        req.oidc.user.email == 'recordriots@gmail.com' ||
        req.oidc.user.email == 'recordshowmania@gmail.com' ||
        req.oidc.user.email == 'exilecds@optonline.net' ||
        req.oidc.user.email == 'ryanb.sy@gmail.com' ||
        req.oidc.user.email == 'johnbastone@optonline.net'  
    ) {
        isAdmin = true;
    }

    await Show.find({ _id: req.params.id })
        .then((show) => {
            if (show.length === 0) {
                res.send('none found');
            } else {
                const canMarkPaid = dashboardOwners(email).includes(show[0].posted_by);
                if (canMarkPaid && !req.session.manualPaymentToken) {
                    req.session.manualPaymentToken = require('node:crypto').randomBytes(32).toString('hex');
                }
                const showObject = helper_functions.createShowObject(show[0]);
                const showId = req.params.id;
                const showName = showObject.name;
                const showDate = showObject.date;
                const dealerRsvpList = showObject.dealer_rsvp_list;
                const waitingList = showObject.waiting_list;
                const numberOfTablesForRent =
                    showObject.number_of_tables_for_rent;
                const maxTablesPerDealer = showObject.max_tables_per_dealer;
                const tableRent = showObject.table_rent;
                const paid = showObject.paid;
                const discountCodes = showObject.discount_codes;
                const dealerInformation = showObject.dealer_information;
                const tablesRented = showObject.tables_rented;
                const archiveNotes = showObject.archive_notes;
                let tablesAvailable;
                numberOfTablesForRent > 0 ? tablesAvailable = true : tablesAvailable = false;
                let maxTablesAvailable;
                if (numberOfTablesForRent < maxTablesPerDealer) {
                    maxTablesAvailable = numberOfTablesForRent;
                } else {
                    maxTablesAvailable = maxTablesPerDealer;
                }

                const dataObject = {
                    name: name,
                    image: image,
                    showId: showId,
                    showName: showName,
                    showDate: showDate,
                    dealerRsvpList: dealerRsvpList,
                    manualPaymentToken: canMarkPaid ? req.session.manualPaymentToken : null,
                    waitingList: waitingList,
                    numberOfTablesForRent: numberOfTablesForRent,
                    maxTablesPerDealer: maxTablesPerDealer,
                    tableRent: tableRent,
                    paid: paid,
                    discountCodes: discountCodes,
                    dealerInformation: dealerInformation,
                    tablesRented: tablesRented,
                    archiveNotes: archiveNotes,
                    tablesAvailable: tablesAvailable,
                    maxTablesAvailable: maxTablesAvailable,
                    dealerInfoUpdated: req.flash('dealerInfoUpdated'),
                    dealerAdded: req.flash('dealerAdded'),
                    dealerDeleted: req.flash('dealerDeleted'),
                    archiveNotesUpdated: req.flash('archiveNotesUpdated'),
                    messageSent: req.flash('messageSent'),
                    rsvpUpdated: req.flash('rsvpUpdated'),
                    notEnoughTables: req.flash('notEnoughTables'),
                    id: req.flash('id')
                };
                isAdmin
                    ? res.render('rsvp-list', dataObject)
                    : res.send('Unauthorized');
            }
        })
        .catch((err) => {
            console.log('error:', err);
            res.send('err');
            // res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        });
};

// Restrict dealer lookup to the same organizer audience as the dealer list.
function manualDealerScope(owners) {
    const excludedIds = (process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '')
        .split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/i.test(id));
    return owners.includes('john bastone') ? { dealer_list_john: true } : { _id: { $nin: excludedIds } };
}
const manualId = v => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const manualEmail = v => typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const regexEscape = v => v.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
const dealerLabel = d => d.name || [d.first_name, d.last_name].filter(Boolean).join(' ');

exports.searchReservationDealers = async (req, res, next) => {
    try {
        const owners = dashboardOwners(req.oidc?.user?.email);
        const id = req.params.id, q = req.query.q;
        if (!owners.length) return res.sendStatus(403);
        if (!manualId(id) || typeof q !== 'string' || q.length > 80) return res.sendStatus(400);
        res.set('Cache-Control', 'private, no-store');
        const show = await Show.findOne({ _id: id, posted_by: { $in: owners } }).select('_id').lean();
        if (!show) return res.sendStatus(403);
        const words = q.trim().split(/\s+/).filter(Boolean);
        if (q.trim().length < 2 || words.length > 8) return res.json([]);
        const terms = words.map(word => {
            const term = new RegExp(regexEscape(word), 'i');
            return { $or: ['name', 'first_name', 'last_name', 'email', 'company_name'].map(key => ({ [key]: term })) };
        });
        const dealers = await Dealer.find({ $and: [manualDealerScope(owners), ...terms] })
            .select('name first_name last_name email').sort({ name: 1, _id: 1 }).limit(20).lean();
        return res.json(dealers.filter(d => dealerLabel(d) && manualEmail(d.email))
            .map(d => ({ id: String(d._id), name: dealerLabel(d), email: d.email })));
    } catch (err) { return next(err); }
};

// Reserve inventory and mirror the booking onto the existing dealer's account
// in one transaction. Keep the old guest entry option for unregistered dealers.
exports.add_dealer_rsvp = async (req, res, next) => {
    const owners = dashboardOwners(req.oidc?.user?.email);
    const { id, dealer_id: dealerId, csrf, name, email, notes = '' } = req.body || {};
    const count = Number(req.body?.number_of_tables);
    if (!owners.length || typeof csrf !== 'string' || !csrf || csrf !== req.session?.manualPaymentToken)
        return res.sendStatus(403);
    if (!manualId(id) || (dealerId && !manualId(dealerId)) || !Number.isSafeInteger(count) || count < 1 ||
        typeof notes !== 'string' || notes.length > 200) return res.sendStatus(400);
    if (!dealerId && (typeof name !== 'string' || !name.trim() || name.trim().length > 50 ||
        !manualEmail(typeof email === 'string' ? email.trim() : ''))) return res.sendStatus(400);
    const Rsvp = require('../models/rsvp');
    try {
        const result = await Show.db.transaction(async session => {
            const show = await Show.findOne({ _id: id, posted_by: { $in: owners } }).session(session).lean();
            if (!show) return 'forbidden';
            if (show.date < bookingHistoryToday() || !show.rsvp ||
                !Number.isSafeInteger(show.number_of_tables_for_rent) || show.number_of_tables_for_rent < count ||
                !Number.isSafeInteger(show.max_tables_per_dealer) || count > show.max_tables_per_dealer ||
                !Number.isFinite(show.table_rent) || show.table_rent < 0) return 'capacity';
            const scope = manualDealerScope(owners);
            let dealer = null;
            if (dealerId) {
                dealer = await Dealer.findOne({ $and: [scope, { _id: dealerId }] }).session(session).lean();
                if (!dealer || !dealerLabel(dealer) || !manualEmail(dealer.email)) return 'unavailable';
            } else {
                // Exact email lookup also links accounts when an admin types the email manually.
                const candidates = await Dealer.find({ email: new RegExp('^' + regexEscape(email.trim()) + '$', 'i') })
                    .limit(2).session(session).lean();
                if (candidates.length > 1) return 'unavailable';
                if (candidates.length === 1) {
                    dealer = await Dealer.findOne({ $and: [scope, { _id: candidates[0]._id }] }).session(session).lean();
                    if (!dealer || !dealerLabel(dealer) || !manualEmail(dealer.email)) return 'unavailable';
                }
            }
            const actualName = dealer ? dealerLabel(dealer) : name.trim();
            const actualEmail = dealer ? dealer.email : email.trim();
            const emailMatch = new RegExp('^' + regexEscape(actualEmail) + '$', 'i');
            if (dealer && (await Dealer.find({ email: emailMatch }).limit(2).session(session).lean()).length > 1)
                return 'unavailable';
            if (dealer?.shows?.some(s => s.id === id)) return 'duplicate';
            if (show.dealer_rsvp_list?.some(r => emailMatch.test(r.email || ''))) return 'duplicate';
            const rent = count * show.table_rent;
            if (!Number.isFinite(rent)) return 'capacity';
            const row = { name: actualName, email: actualEmail, notes, number_of_tables: count, paid: false, rent_due: rent };
            const saved = await Show.updateOne({
                _id: id, posted_by: { $in: owners }, rsvp: true,
                number_of_tables_for_rent: { $gte: count }, max_tables_per_dealer: { $gte: count },
                table_rent: show.table_rent, 'dealer_rsvp_list.email': { $not: emailMatch }
            }, { $inc: { number_of_tables_for_rent: -count }, $push: { dealer_rsvp_list: row },
                $pull: { waiting_list: { email: emailMatch } } }, { session });
            if (saved.modifiedCount !== 1) return 'conflict';
            if (dealer) {
                const isJohn = show.posted_by === 'john bastone';
                const date = moment(show.date, 'YYYY-MM-DD', true);
                const mirror = { ...row, id, name: show.name, city: show.city, state: show.state,
                    date: date.format('dddd, MMMM Do, YYYY'), month: date.format('MMM'), day: date.format('D'),
                    year: date.format('YYYY'), posted_by: show.posted_by, posted_by_steve: !isJohn, posted_by_john: isJohn };
                delete mirror.email;
                const mirrored = await Dealer.updateOne({ _id: dealer._id, 'shows.id': { $ne: id } },
                    { $push: { shows: mirror }, $set: { [isJohn ? 'dealer_list_john' : 'dealer_list_steve']: true } },
                    { session });
                if (mirrored.modifiedCount !== 1) throw new Error('Manual RSVP dealer copy changed');
            }
            await Rsvp.create([{ name: actualName, show: show.name,
                date: moment(show.date, 'YYYY-MM-DD', true).format('dddd, MMMM Do, YYYY'),
                posted_by: show.posted_by, tables_rented: count, rent_due: rent, createdAt: new Date() }], { session });
            return dealer ? 'linked' : 'guest';
        });
        if (result === 'forbidden') return res.sendStatus(403);
        if (result === 'linked' || result === 'guest')
            req.flash('dealerAdded', result === 'linked' ? 'Dealer added. Reservation is also visible in My RSVPs.' : 'Unregistered dealer added to the show roster.');
        else req.flash('notEnoughTables', {
            duplicate: 'This dealer already has a reservation. Edit the existing RSVP instead.',
            unavailable: 'Dealer could not be matched uniquely. Search again or check the dealer account.',
            capacity: 'Not enough available tables, or the show is no longer open for reservations.',
            conflict: 'Availability changed. Reopen this page and try again.'
        }[result] || 'Reservation not added.');
        return res.redirect('/admin/rsvp-list/' + id);
    } catch (err) { return next(err); }
};

exports.delete_dealer_rsvp = (req, res, next) => bookings.cancelBooking(req, res, next, true);

// render print view
exports.render_rsvp_print_view = async (req, res) => {
    const show = await Show.find({ _id: req.params.id });
    const showObject = helper_functions.createShowObject(show[0]);
    const showId = req.params.id;
    const showName = showObject.name;
    const showDate = showObject.date;
    const dealerRsvpList = showObject.dealer_rsvp_list;

    let isAdmin = false;

    if (
        req.oidc.user.email == 'clubmekon@gmail.com' ||
        req.oidc.user.email == 'recordriots@gmail.com' ||
        req.oidc.user.email == 'recordshowmania@gmail.com' ||
        req.oidc.user.email == 'exilecds@optonline.net' ||
        req.oidc.user.email == 'ryanb.sy@gmail.com' ||
        req.oidc.user.email == 'johnbastone@optonline.net'  
    ) {
        isAdmin = true;
    }

    const dataObject = {
        showId: showId,
        showName: showName,
        showDate: showDate,
        dealerRsvpList: dealerRsvpList,
    };

    isAdmin ? res.render('print-view', dataObject) : res.send('unauthorized');
};

// render waiting list
exports.render_waiting_list = async (req, res) => {
    const name = req.oidc.user.name || '';
    // *** TODO *** find fallbak image
    const image = req.oidc.user.picture || '';
    const email = req.oidc.user.email || '';

    const show = await Show.find({ _id: req.params.id });
    const dataObject = {
        show_id: req.params.id,
        name: name,
        image: image,
        email: email,
        show: show[0],
        messageSent: req.flash('messageSent')
    };

    res.render('waitinglist', dataObject);
};

exports.delete_from_waiting_list = (req, res, next) => bookings.leaveQueue(req, res, next, true);

// save discount
exports.save_discount = async (req, res) => {
    const id = req.body.id;
    const email = req.body.email;
    const amount = req.body.discount_amount;
    const code = generateRandomString(8);
    const show = await Show.find({ _id: id });
    const discount = {
        code: code,
        amount: amount,
    };

    function generateRandomString(length) {
        let result = '';
        const characters =
            'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        const charactersLength = characters.length;
        for (let i = 0; i < length; i++) {
            result += characters.charAt(
                Math.floor(Math.random() * charactersLength)
            );
        }
        return result;
    }

    show[0].discount_codes.addToSet(discount);
    show[0].save();

    res.redirect(`/admin/rsvp-list/${id}`);
};

// delete discount
exports.delete_discount = async (req, res) => {
    const id = req.body.id;
    const code = req.body.code;

    // update show db
    const filter = {
        _id: id,
    };
    const update = {
        $pull: {
            discount_codes: {
                code: code,
            },
        }
    };
    await Show.updateOne(filter, update)
        .catch((err) => {
            console.log(err);
            res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        });

    res.redirect(`/admin/rsvp-list/${id}`);
};

// Count each retained, confirmed show once per dealer email.
function bookingCountsByEmail(shows, today) {
    const counts = new Map();
    for (const show of shows) {
        if (!moment(show.date, 'YYYY-MM-DD', true).isValid()) continue;
        const key = show.date >= today ? 'upcomingCount' : 'pastCount';
        const emails = new Set((show.dealer_rsvp_list || [])
            .map(row => typeof row.email === 'string' ? row.email.toLowerCase() : '')
            .filter(Boolean));
        for (const email of emails) {
            if (!counts.has(email)) counts.set(email, { upcomingCount: 0, pastCount: 0 });
            counts.get(email)[key]++;
        }
    }
    return counts;
}

function bookingHistoryToday() {
    const dateParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const part = type => dateParts.find(p => p.type === type).value;
    return [part('year'), part('month'), part('day')].join('-');
}

// Recompute the same Steve-side audience for the email preview and actual send.
exports.pastOnlyEmailAudience = async function (adminEmail) {
    const owners = dashboardOwners(adminEmail || '');
    if (!owners.includes('mayfieldmouse')) return null;
    const excludedIds = (process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '')
        .split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/i.test(id));
    const [dealers, shows] = await Promise.all([
        Dealer.find({ _id: { $nin: excludedIds } }).select('email').lean(),
        Show.find({ posted_by: { $in: owners } }).select('date dealer_rsvp_list.email').lean()
    ]);
    const counts = bookingCountsByEmail(shows, bookingHistoryToday());
    const recipients = new Set();
    for (const dealer of dealers) {
        const email = typeof dealer.email === 'string' ? dealer.email.trim().toLowerCase() : '';
        const totals = counts.get(email);
        if (totals && totals.pastCount > 0 && totals.upcomingCount === 0 &&
            /^[a-z0-9.!#$%&'*+\/=?^_~{|}-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)) {
            recipients.add(email);
        }
    }
    return Array.from(recipients).sort();
};

// render dealers list or one dealer's reservation history
exports.render_dealers_list = async (req, res, next) => {
    try {
        const name = req.oidc.user.name || '';
        const image = req.oidc.user.picture || '';
        const owners = dashboardOwners(req.oidc.user.email || '');
        if (!owners.length) return res.sendStatus(403);
        res.set('Cache-Control', 'private, no-store');
        const canViewHistory = owners.includes('mayfieldmouse');
        const excludedIds = (process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '')
            .split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/i.test(id));
        const scope = owners.includes('john bastone')
            ? { dealer_list_john: true }
            : { _id: { $nin: excludedIds } };
        if (req.query.dealer !== undefined) {
            if (!canViewHistory) return res.sendStatus(403);
            const id = req.query.dealer;
            if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return res.sendStatus(400);
            const dealer = await Dealer.findOne({ $and: [scope, { _id: id }] })
                .select('name first_name last_name company_name email').lean();
            if (!dealer) return res.sendStatus(404);

            const upcoming = [], past = [];
            const email = typeof dealer.email === 'string' ? dealer.email.trim() : '';
            const today = bookingHistoryToday();
            if (email) {
                // Use the show's reservation roster as the source of truth, not
                // the dealer mirror or activity log (which can contain cancellations).
                const escaped = email.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
                const emailMatch = new RegExp('^' + escaped + '$', 'i');
                const docs = await Show.find({
                    posted_by: { $in: owners }, 'dealer_rsvp_list.email': emailMatch
                }).select('date name city state venue dealer_rsvp_list').lean();
                for (const show of docs) {
                    const date = moment(show.date, 'YYYY-MM-DD', true);
                    if (!date.isValid()) continue;
                    const bookings = (show.dealer_rsvp_list || []).filter(row =>
                        typeof row.email === 'string' && row.email.toLowerCase() === email.toLowerCase());
                    if (!bookings.length) continue;
                    const tableCount = bookings.reduce((sum, row) => sum +
                        (Number.isFinite(row.number_of_tables) ? row.number_of_tables : 0), 0);
                    const record = {
                        id: String(show._id), date: show.date, displayDate: date.format('ddd, MMM D, YYYY'),
                        name: show.name, location: [show.city, show.state].filter(Boolean).join(', '),
                        venue: show.venue, tableCount
                    };
                    (show.date >= today ? upcoming : past).push(record);
                }
            }
            upcoming.sort((a,b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
            past.sort((a,b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
            return res.render('dealers-list', {
                name, image, dealerHistory: true,
                dealerName: dealer.name || [dealer.first_name, dealer.last_name].filter(Boolean).join(' ') || 'Dealer',
                companyName: dealer.company_name, upcoming, past,
                upcomingCount: upcoming.length, pastCount: past.length, missingEmail: !email
            });
        }
        let dealersList = await Dealer.find(scope);
        if (canViewHistory) {
            // One projected query across Steve's shows, rather than a query for each dealer.
            const shows = await Show.find({ posted_by: { $in: owners } })
                .select('date dealer_rsvp_list.email').lean();
            const counts = bookingCountsByEmail(shows, bookingHistoryToday());
            dealersList = dealersList.map(dealer => {
                const email = typeof dealer.email === 'string' ? dealer.email.trim().toLowerCase() : '';
                const totals = counts.get(email) || { upcomingCount: 0, pastCount: 0 };
                return Object.assign(dealer.toObject(), totals);
            });
        }
        return res.render('dealers-list', { name, image, dealersList, canViewHistory, messageSent: req.flash('messageSent') });
    } catch (err) { return next(err); }
};

// edit dealer information
exports.edit_dealer_information = async (req, res, next) => {
    const id = req.params.id;
    const dealerInformation = req.body.dealer_information;

    // save rsvp to shows db
    const show = await Show.findOne({ _id: id });
 
    show.dealer_information = dealerInformation;
    show.save().catch((err) => {
        console.log(err);
        res.send('error');
    });

    req.flash('dealerInfoUpdated', 'Dealer information has been updated.')

    next();
};

// edit_archive_notes
exports.edit_archive_notes = async (req, res, next) => {
    const id = req.params.id;
    const archiveNotes = req.body.archive_notes;

    // save rsvp to shows db
    const show = await Show.findOne({ _id: id });
 
    show.archive_notes = archiveNotes;
    show.save().catch((err) => {
        console.log(err);
        res.send('error');
    });

    req.flash('archiveNotesUpdated', 'Archive notes have been updated.')

    next();
};


