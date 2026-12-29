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

// Add against current availability, even when this page has been open for a while.
exports.add_dealer_rsvp = async (req, res, next) => {
    if (!bookings.isShowAdmin(req)) return res.sendStatus(403);
    const { id, name, email, notes } = req.body;
    const count = Number(req.body.number_of_tables);
    if (!Number.isSafeInteger(count) || count < 1) return res.sendStatus(400);
    try {
        const result = await Show.updateOne(
            { _id: id, number_of_tables_for_rent: { $gte: count } },
            { $inc: { number_of_tables_for_rent: -count },
              $push: { dealer_rsvp_list: { name, email, notes, number_of_tables: count,
                  rent_due: count * Number(req.body.table_rent) } } }
        );
        if (result.modifiedCount) req.flash('dealerAdded', 'Dealer has been added.');
        else req.flash('notEnoughTables', 'Insufficient tables available.');
        return res.redirect('/admin/rsvp-list/' + id);
    } catch (err) {
        return next(err);
    }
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

// render dealers list
exports.render_dealers_list =  async (req, res) => {
    const name = req.oidc.user.name || '';
    // *** TODO *** find fallbak image
    const image = req.oidc.user.picture || '';
    const email = req.oidc.user.email || '';
    
    let dealersList;

    if (email == 'exilecds@optonline.net' || email == 'johnbastone@optonline.net' || email == 'recordshowmania@gmail.com') {
        await Dealer.find({dealer_list_john: true})
            .then((dealers) => {
                dealersList = dealers;
            })
            .catch((err) => {
                console.log(err);
                res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
            });
    } else {
        // Keep list opt-outs out of both the directory and its Email All Dealers form.
        const excludedIds = (process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '')
            .split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/i.test(id));
        await Dealer.find({ _id: { $nin: excludedIds } })
            .then((dealers) => {
                dealersList = dealers;
            })
            .catch((err) => {
                console.log(err);
                res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
            });
    }
    

    res.render('dealers-list', {
        name: name,
        image: image,
        dealersList: dealersList,
        messageSent: req.flash('messageSent')
    });
}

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
