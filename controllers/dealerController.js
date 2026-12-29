const Show = require('../models/show');
const Dealer = require('../models/dealer');
const Cancellation = require('../models/cancellation');
const WaitlistEvent = require('../models/waitlistEvent');
const moment = require('moment');
const nodemailer = require('nodemailer');
const transporter = nodemailer.createTransport({
    host: process.env.BREVO_SMTP_SERVER,
    port: process.env.BREVO_SMTP_PORT,
    secure: false, // true for port 465, false for other ports
    auth: {
        user: process.env.BREVO_LOGIN,
        pass: process.env.BREVO_SMTP_KEY,
    },
});

// Show docs use posted_by to indicate which organizer to send dealer-facing
// email from ('mayfieldmouse' = Steve, 'john bastone' = John). Falls back to
// Steve's address for any other value so a sendMail call never gets an
// empty 'from'.
function getSenderEmail(postedBy) {
    if (postedBy === 'john bastone') {
        return '"John Bastone" <john@vinylsteve.com>';
    }
    return '"Steve Gritzan" <steve@vinylsteve.com>';
}

// Rebuild dealer state from the authenticated identity even on a direct link.
exports.check_if_dealer_exists = async (req, res, next) => {
    try {
        const user = req.oidc?.user;
        const email = typeof user?.email === 'string' ? user.email.trim() : '';
        const image = typeof user?.picture === 'string' ? user.picture : '';
        const session = req.session;
        if (!session) return next(Object.assign(new Error(), { code: 'SESSION_UNAVAILABLE', status: 503 }));
        delete session.user_id;
        delete session.email;
        delete session.name;
        delete session.image;
        if (!email) return next(Object.assign(new Error(), { code: 'LOGIN_EMAIL_MISSING', status: 401 }));
        const dealer = await Dealer.findOne({ email });
        if (!dealer) {
            console.info(JSON.stringify({event: 'dealer_profile_required', page: req.route?.path === '/my-rsvps' ? 'reservations' : 'dealer'}));
            return res.render('signup-form', { email, image });
        }
        session.user_id = String(dealer._id);
        session.email = dealer.email;
        session.name = [dealer.first_name, dealer.last_name].filter(Boolean).join(' ') || dealer.name || user.name || 'Dealer';
        session.image = dealer.image || image;
        res.locals.currentDealer = dealer;
        return next();
    } catch (err) { return next(err); }
};

// Edit the welcome message here. Both email formats use the same rules.
function dealerWelcome(dealer) {
    const first = String(dealer.first_name || '').trim().replace(/\s+/g, ' ') || 'there';
    const greeting = 'Hi ' + first + '!';
    const intro = 'Welcome to VinylSteve! We’re glad you’ve joined the Record Riots dealer community. Here’s how to book your first show and manage your tables.';
    const rules = [
        ['Book online.', 'Reserve tables at VinylSteve.com. We don’t take reservations by phone, email or text. Check back often for new shows.'],
        ['Check your reservations.', 'Log in and click the yellow CLICK FOR RSVPS HERE button to see your reservations and waiting lists.'],
        ['Cancel early.', 'If you can’t make a show, click the X next to your reservation and confirm the cancellation so another dealer can take your place. Repeated late cancellations may mean you’ll need to prepay for future shows.'],
        ['Payment.', 'For Steve’s shows, pay at the show around 2 PM or choose Pay Rent in My RSVPs to pay by card through Stripe (3.5% fee), Venmo (@irisrecordsjc) or PayPal. Venmo and PayPal have no added fee. Zelle is also available at recordriots@gmail.com. John’s shows are cash only, payable at the show.'],
        ['Special requests.', 'Need wall space, electricity or an extra chair? Tell us in the private Dealer Notes section when booking. We’ll do our best to accommodate you.'],
        ['Sold out?', 'Join the waiting list. We’ll email you if space opens up. A notification doesn’t reserve a table. Available tables are first come, first served, and there’s no obligation to book.']
    ];
    const button = 'BOOK YOUR NEXT RECORD RIOT';
    const url = 'https://www.vinylsteve.com/home';
    const closing = 'Questions? Just reply to this email. See you at the shows!';
    const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return {
        from: '"Record Riots" <steve@vinylsteve.com>',
        replyTo: 'recordriots@gmail.com',
        to: { address: dealer.email },
        subject: 'Welcome to the Record Riots dealer community!',
        text: [greeting, intro, ...rules.map(pair => pair.join(' ')), button + '\n' + url,
            closing, 'Steve & John\nRecord Riots\nhttps://www.recordriots.com/'].join('\n\n'),
        html:             '<div style="max-width:600px;margin:auto;font:16px/1.5 Arial,sans-serif;color:#202020;background:#fff;padding:20px">' +
            '<h2 style="margin:0">Welcome to VinylSteve!</h2><p>' + escape(greeting) + '</p><p>' +
            escape(intro.replace('Welcome to VinylSteve! ', '')) + '</p>' +
            rules.map(([title, body]) => '<p><strong>' + escape(title) + '</strong> ' + escape(body) + '</p>').join('') +
            '<p><a style="display:inline-block;background:#ffeb00;color:#000;font-weight:bold;text-decoration:none;padding:12px 16px;border-radius:6px" href="' + url + '">' + button + '</a></p>' +
            '<p>' + closing + '</p><strong>Steve &amp; John</strong><br><a href="https://www.recordriots.com/">Record Riots</a></div>'
    };
}

async function welcomeOnce(dealer) {
    // Claim the address before SMTP delivery. MongoDB enforces a unique _id
    // even when two signup requests finish on different servers.
    try {
        await Dealer.db.collection('dealer_welcomes').insertOne({
            _id: dealer.email.trim().toLowerCase(), claimedAt: new Date()
        });
    } catch (err) {
        if (err.code === 11000) return;
        throw err;
    }
    await transporter.sendMail(dealerWelcome(dealer));
}

exports.save_dealer_info = async (req, res, next) => {
    const email = req.oidc.user.email;
    if (typeof email !== 'string' || !email.trim()) return res.sendStatus(400);
    try {
        const existing = await Dealer.findOne({ email });
        const user = existing || await new Dealer({ ...req.body, email }).save();
        req.session.user_id = user._id;
        req.session.name = user.name || [user.first_name, user.last_name].join(' ');
        req.session.email = email;
        req.session.image = user.image;
        if (!existing) {
            // A mail provider outage must not prevent registration or login.
            welcomeOnce(user).catch(err => console.error('Dealer welcome failed', user._id, err.code || err.name));
        }
        return res.redirect('/home');
    } catch (err) {
        return next(err);
    }
};

// show dealer rsvps - dealer view
exports.show_dealer_rsvps = async (req, res, next) => {
    const name = req.session.name;
    // *** TODO *** find fallback image
    const image = req.session.image;
    const email = req.session.email;
 
    let message;
    let shows = []; // Array is now 'shows' and will only contain upcoming events
    let waitingListShows = []; // Shows the dealer is on the waiting list for (upcoming only)

    // Helper function to sort shows by date
    // Sorts in ascending order (oldest date first) to show the next upcoming show first.
    let sortByDate = (array, ascending = true) => {
        return array.sort(function (a, b) {
            // Use moment with the formatted date string for reliable date comparison
            const dateA = moment(a.date, 'MMM D, YYYY');
            const dateB = moment(b.date, 'MMM D, YYYY');

            if (ascending) {
                return dateA - dateB;
            } else {
                return dateB - dateA;
            }
        });
    };

    try {
        const dealer = res.locals.currentDealer;
        if (!dealer || dealer.email !== email) {
            return next(Object.assign(new Error(), { code: 'DEALER_SESSION_MISMATCH', status: 401 }));
        }
        const allShows = dealer.shows || [];
        // Load upcoming reservations together, regardless of how many years of shows are on file.
        const ids = allShows.map(row=>row.id).filter(id=>/^[a-f0-9]{24}$/i.test(id));
        const docs = await Show.find({_id:{$in:ids},date:{$gte:moment().format('YYYY-MM-DD')}});
        const upcoming = new Map(docs.map(doc=>[String(doc._id),doc]));

        for (let i = 0; i < allShows.length; i++) {
            const dealerShow = allShows[i];
            
            // Fetch the full show details using the ID stored in the dealer's array
            const showData = upcoming.get(String(dealerShow.id));

            if (showData) {
                const rawDate = showData.date; // Assuming this is in a sortable format like YYYY-MM-DD
                const formattedDate = moment(rawDate).format('MMM D, YYYY');
                
                // Assign the formatted date and location for display
                dealerShow.date = formattedDate; 
                dealerShow.city = showData.city; 
                dealerShow.state = showData.state; 

                // Check if the show date is today or in the future
                if (moment().isSameOrBefore(rawDate, 'day')) {
                    const booking = showData.dealer_rsvp_list.find(row => row.email === email);
                    if (booking) {
                        shows.push({ ...dealerShow.toObject(), venue:showData.venue,
                            hours:showData.start && showData.end ? moment(showData.start,'HH:mm').format('LT')+' – '+moment(showData.end,'HH:mm').format('LT') : '',
                            info:showData.dealer_information, name:showData.name, rsvp_id: String(booking._id),
                            number_of_tables: booking.number_of_tables, rent_due: booking.rent_due ?? dealerShow.rent_due,
                            paid: booking.paid || dealerShow.paid });
                    }
                } 
                // Past shows are now ignored and not added to the 'shows' array.
            }
        }

        // Apply sorting (ascending, next show first)
        shows = sortByDate(shows, true);

        // Waiting list is stored on the Show doc itself (waiting_list array),
        // not on the Dealer doc, so it needs its own query.
        const waitingListShowDocs = await Show.find({ 'waiting_list.email': email });

        for (let i = 0; i < waitingListShowDocs.length; i++) {
            const showData = waitingListShowDocs[i];
            const rawDate = showData.date;

            // Only show upcoming waiting-list entries, same as confirmed RSVPs
            if (moment().isSameOrBefore(rawDate, 'day')) {
                const waitingListEntry = showData.waiting_list.find((entry) => entry.email === email);
                waitingListShows.push({
                    id: showData._id.toString(),
                    user_id: waitingListEntry ? waitingListEntry.user_id : undefined,
                    wait_id: String(waitingListEntry._id),
                    name: showData.name,
                    city: showData.city,
                    state: showData.state,
                    date: moment(rawDate).format('MMM D, YYYY')
                });
            }
        }

        waitingListShows = sortByDate(waitingListShows, true);
    } catch(err) {
        return next(err);
    }
        
    const dataObject = {
        name: name,
        image: image,
        email: email,
        // Pass the single 'shows' array containing only upcoming RSVPs
        shows: shows,
        waitingListShows: waitingListShows,
        message: message,
        discountFailure: req.flash('discountFailure'),
        discountSuccess: req.flash('discountSuccess'),
    }

    const dashboard = require('./dashboard');
    if (dashboard.classic(req,res,'dealer')) return res.render('my-rsvps',dataObject);
    dataObject.isAdmin = exports.isShowAdmin(req);
    return res.render('dealer-dashboard', dashboard.dealer(dataObject));
}

exports.isShowAdmin = req => [
    'clubmekon@gmail.com',
    'recordriots@gmail.com',
    'recordshowmania@gmail.com',
    'exilecds@optonline.net',
    'ryanb.sy@gmail.com',
    'johnbastone@optonline.net'
].includes(req.oidc.user.email);

const validId = id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

// A reservation ID changes on rebooking. Never release a newer booking
// from an old form, or credit tables based on a browser-supplied count.
exports.cancelBooking = async (req, res, next, admin = false) => {
    const showId = admin ? req.body.id : req.body.show_id;
    const rsvpId = req.body.rsvp_id;
    if (admin && !exports.isShowAdmin(req)) return res.sendStatus(403);
    const done = () => admin ? res.redirect('/admin/rsvp-list/' + showId) : next();
    if (!validId(showId)) return res.sendStatus(400);
    if (!validId(rsvpId)) return done();
    try {
        const show = await Show.findById(showId).lean();
        const row = show?.dealer_rsvp_list.find(r => String(r._id) === rsvpId);
        if (!row || (!admin && (!req.session.email || row.email !== req.session.email || row.paid))) return done();
        const count = row.number_of_tables;
        if (!Number.isSafeInteger(count) || count < 0) return res.sendStatus(409);
        const email = row.email;
        const name = row.name;
        const showName = show.name;
        const date = show.date;
        const postedBy = show.posted_by;
        const match = { _id: rsvpId, number_of_tables: count };
        if (email) match.email = email;
        if (!admin) match.paid = { $ne: true };

        // Capture only the original dealer-side entry before releasing the tables.
        const dealer = email ? await Dealer.findOne({ email }).lean() : null;
        const mirror = dealer?.shows.find(s => s.id === showId);
        const released = await Show.findOneAndUpdate(
            { _id: showId, dealer_rsvp_list: { $elemMatch: match } },
            { $pull: { dealer_rsvp_list: { _id: rsvpId } },
              $inc: { number_of_tables_for_rent: count } },
            { new: true }
        );
        if (!released) return done();
        if (mirror?._id && !released.dealer_rsvp_list.some(r => r.email === email)) {
            await Dealer.updateOne({ _id: dealer._id },
                { $pull: { shows: { _id: mirror._id, id: showId } } });
        }
        if (admin) req.flash('dealerDeleted', 'Dealer has been deleted.');

        if (!admin) {
            await new Cancellation({ name, show: showName, date, posted_by: postedBy, canceledOn: new Date() }).save();
            await transporter.sendMail({
                    from: '"Vinyl Steve" <info@vinylsteve.com>', // sender address
                    to: 'ryanbsy@gmail.com',
                    subject: 'Vinyl Steve Cancellation', // subject line
                    text: `${name} has canceled their RSVP for "${showName}" on ${date}.`, // plain text body
                    /**
                     * html:// html body
                     *  */
                }).catch(console.error);
        }

        await exports.notifyOpening(released, count);

        return done();
    } catch (err) {
        return next(err);
    }
};

exports.notifyOpening = async (released, count) => {
    const { name: showName, date, posted_by: postedBy, _id: showId } = released;
    // Notify the whole list as it stood when the booking was released.
    if (count > 0 && released.number_of_tables_for_rent > 0 && released.waiting_list.length) {
        const senderEmail = getSenderEmail(postedBy);
        const url = 'https://www.vinylsteve.com/show/' + showId;
        const opening = 'A table opened up for ' + showName + ' on ' + date + '.';
        const terms = 'Everyone on this show’s waiting list gets this email. Tables are first come, first served. This alert does not reserve a table for you.';
        const action = 'If you still want a table, sign in and complete your RSVP right away. The show may sell out again before you get there.';
        const recipients = new Set(released.waiting_list.map(entry => entry.email).filter(Boolean));
        await Promise.all([...recipients].map(to => transporter.sendMail({
            from: senderEmail, to,
            subject: 'Table opening — ' + showName + ' — ' + date,
            text: [opening, terms, action, url].join('\n\n'),
            html: '<p>' + escapeNotice(opening) + '</p><p><strong>' + terms + '</strong></p><p>' + action + '</p><p><a href="' + url + '">Check availability and RSVP</a></p>'
        }).catch(console.error)));
    }
};

exports.delete_rsvp = (req, res, next) => exports.cancelBooking(req, res, next);

function escapeNotice(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// save dealer to waitinglist
exports.save_dealer_to_waitinglist = async (req, res) => {
    const showId = req.body.id;
    const userId = req.body.user_id;
    const name = req.body.name;
    const email = req.body.email;

    const show = await Show.findOne({ _id: showId });

    // if dealer already has a confirmed RSVP for this show, send them to
    // the same page used elsewhere for that case instead of letting them
    // double up on a waiting list they don't need to be on
    const alreadyRegistered = show.dealer_rsvp_list.some((entry) => entry.email === email);
    if (alreadyRegistered) {
        res.redirect('/already-registered');
        return;
    }

    // if dealer is already on the waiting list, don't add them again
    const alreadyOnWaitingList = show.waiting_list.some((entry) => entry.email === email);
    if (alreadyOnWaitingList) {
        res.redirect('/already-on-waiting-list');
        return;
    }

    // addToSet doesn't dedupe here since waiting_list entries are schema
    // subdocuments (each gets its own auto-generated _id), so the explicit
    // check above is what actually prevents duplicates. This atomic guard
    // also covers the race where two requests from the same dealer land
    // at nearly the same time (including one that RSVPs while the other
    // is still trying to join the waiting list).
    const joined = await Show.findOneAndUpdate(
        { _id: showId, 'waiting_list.email': { $ne: email }, 'dealer_rsvp_list.email': { $ne: email } },
        { $push: { waiting_list: { user_id: userId, name: name, email: email } } }
    );

    if (!joined) return res.redirect('/my-rsvps');

    // log waitlist join for the daily summary email
    const waitlistJoinEvent = new WaitlistEvent({
        name: name,
        email: email,
        show: show.name,
        date: show.date,
        posted_by: show.posted_by,
        action: 'joined',
        eventAt: new Date()
    });

    await waitlistJoinEvent.save().catch((err) => {
        console.log(err);
    });

    const title = 'You’re on the waiting list. No table is reserved for you.';
    const greeting = 'Thanks, ' + name + '! You’re on the waiting list for ' + show.name + ' on ' + show.date + '.';
    const notice = 'If a table opens up, we’ll email you. Everyone on this show’s waiting list gets the same email.';
    const rule = 'Tables are first come, first served.';
    const action = 'If you want the table, sign in to VinylSteve and complete your RSVP as soon as you get the alert. You have a reservation only when VinylSteve confirms it. If you can’t make it, you can ignore the alert.';
    await transporter.sendMail({
        from: getSenderEmail(show.posted_by), to: email,
        subject: 'WAITING LIST ONLY — ' + show.name + ' — ' + show.date,
        text: [title, greeting, notice, rule, action, 'Steve & John'].join('\n\n'),
        html: '<h2>' + title + '</h2><p>' + escapeNotice(greeting) + '</p><p>' + notice +
            '</p><p><strong>' + rule + '</strong></p><p>' + action + '</p><p>Steve &amp; John</p>'
    }).catch(console.error);

    res.render('waitinglist-confirmation');
}

// Leaving a queue never changes inventory or a confirmed booking. Return the
// pre-update document so only the request that removed this entry logs a leave.
exports.leaveQueue = async (req, res, next, admin = false) => {
    const { show_id: showId, wait_id: waitId } = req.body;
    if (admin && !exports.isShowAdmin(req)) return res.sendStatus(403);
    if (!validId(showId)) return res.sendStatus(400);
    const target = admin ? '/admin/waitinglist/' + showId : '/my-rsvps';
    if (!validId(waitId)) return res.redirect(target);
    const entry = { _id: waitId };
    if (!admin) {
        if (!req.session.email) return res.sendStatus(403);
        entry.email = req.session.email;
    }
    try {
        const before = await Show.findOneAndUpdate(
            { _id: showId, waiting_list: { $elemMatch: entry } },
            { $pull: { waiting_list: entry } }, { new: false }
        );
        if (before) {
            const left = before.waiting_list.find(w => String(w._id) === waitId);
            await new WaitlistEvent({ name: left.name, email: left.email, show: before.name,
                date: before.date, posted_by: before.posted_by, action: 'left', eventAt: new Date()
            }).save();
        }
        return res.redirect(target);
    } catch (err) {
        return next(err);
    }
};

exports.leave_waiting_list = (req, res, next) => exports.leaveQueue(req, res, next);

// render discount page
exports.render_discount_page = (req, res) => {
    const id = req.params.id;
    res.render('discount', { id: id });
}

// apply discount
exports.save_discount = async (req, res, next) => {
    const id = req.body.id;
    const email = req.body.email;
    const rent = req.body.rent;
    const discount_code = req.body.code;
    let amount;

    // verify discount code and amount
    await Show.findOne({ _id: id})
            .then((show) => {
                const discountCode = show.discount_codes.find(({ code }) => code === discount_code);
                if (discountCode) {
                    req.flash('discountSuccess', 'Discount code has been applied.');
                    amount = discountCode.amount;
                }  else {
                    req.flash('discountFailure', 'Discount code not found.');
                }
            })
            .catch((err) => {
                console.log(err)
                res.render(err);
            });

    // update shows db
    await Show.findOneAndUpdate(
        { _id: id } ,
        { 
            $set: {
                'dealer_rsvp_list.$[el].rent_due': rent - amount
            }
        },
        { arrayFilters: [ { 'el.email': email }] }
    )
    .catch((err) => {
        console.log(err);
        res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
    });

    await Dealer.findOneAndUpdate(
        { email: email },
        { $set: {
            'shows.$[el].rent_due': rent - amount
            }
        },
        { arrayFilters: [{ 'el.id': id }] }
    )
    .catch((err) => {
        console.log(err);
        res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
    });

    res.redirect('/my-rsvps')
}

// render edit profile page
exports.render_edit_profile = async (req, res) => {
    let dealerInfo;
    await Dealer.findOne({ email: req.session.email })
        .then((result) => {
            dealerInfo = result;
        })
        .catch((err) => {
            console.log(err);
            res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        });
    res.render('edit-profile', {
        dealerInfo: dealerInfo,
        image: dealerInfo.image
    });
}

// save profile
exports.save_profile = async (req, res) => {
    const filter = { email: req.session.email };

    const update = req.body;

    await Dealer.findOneAndUpdate(filter, update)
        .catch((err) => {
            console.log(err);
            res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        });
    
    req.flash('profileUpdated', 'Profile has been successfully updated.');

    res.redirect('/home');
}

