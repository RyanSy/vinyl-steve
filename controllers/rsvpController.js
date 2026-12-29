const Show = require('../models/show'); 
const Dealer = require('../models/dealer');
const Rsvp = require('../models/rsvp');
const helperFunctions = require('../util/helperFunctions');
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

function reservationInstructions(postedBySteve) {
    const senderEmail = postedBySteve ? '"Steve Gritzan" <steve@vinylsteve.com>' : '"John Bastone" <john@vinylsteve.com>';
    const portal = 'https://www.vinylsteve.com/my-rsvps';
    const payment = postedBySteve
        ? 'We’ll collect your table rent in cash around 2 PM during the show unless you’ve already paid through VinylSteve. To pay in advance, open My RSVPs and choose Pay Rent. You can use a credit card, Venmo (when available) or PayPal.'
        : 'Please bring cash for your table rent. John collects it around 1:30 PM during the show.';
    const cancel = 'If your plans change, it’s your responsibility to cancel as soon as possible so another dealer can take the space.';
    const steps = 'Open My RSVPs, find this show, choose Delete and confirm.' +
        (postedBySteve ? ' If you’ve already paid, email recordriots@gmail.com to cancel.' : '');
    return { senderEmail, payment, cancel, steps, portal };
}

async function sendTableUpdate(show, email, previous, count, rent) {
    const { senderEmail, payment, cancel, steps, portal } = reservationInstructions(show.posted_by === 'mayfieldmouse');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(show.date)
        ? new Date(show.date + 'T00:00:00Z').toLocaleDateString('en-US', {dateStyle: 'full', timeZone: 'UTC'})
        : show.date;
    const tables = n => n + (n === 1 ? ' table' : ' tables');
    const amount = rent.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    const heading = 'Your reservation has been updated!';
    const event = show.name + ' — ' + date;
    const oldCount = 'Previous reservation: ' + tables(previous);
    const newCount = 'Updated reservation: ' + tables(count);
    const due = 'New rent due: ' + amount;
    const instructions = rent > 0 ? payment : 'No payment is due.';
    const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await transporter.sendMail({
        from: senderEmail, to: email,
        subject: 'UPDATED RESERVATION — ' + event,
        text: [heading, event, oldCount, newCount, due, instructions, cancel, steps, portal, 'Steve & John'].join('\n\n'),
        html: '<h2>' + heading + '</h2><p><strong>' + escape(event) + '</strong></p>' +
            '<p>' + oldCount + '<br><strong>' + newCount + '<br>' + due + '</strong></p>' +
            '<p>' + escape(instructions) + '</p><p><strong>' + escape(cancel) + '</strong></p>' +
            '<p>' + escape(steps) + '</p><p><a href="' + portal + '">Open My RSVPs</a></p><p>Steve &amp; John</p>'
    });
}

// save rsvp
exports.save_rsvp = async (req, res, next) => {
    const user = req.session.name;
    // *** TODO *** find fallbak image
    const userImage = req.session.image;
    const userEmail = req.session.email;

    const showId = req.body.id;
    const showName = req.body.name;
    const showCity = req.body.city;
    const showState = req.body.state;
    const showDate = req.body.date;
    const showMonth = req.body.month;
    const showDay = req.body.day;
    const showYear = req.body.year;
    const tableRent = Number(req.body.table_rent);
    const dealerName = req.session.name;
    // req.body fields arrive as strings — must coerce to Number before
    // using them in arithmetic or in a Mongo numeric comparison ($gte),
    // otherwise the comparison compares by BSON type and can behave
    // unexpectedly.
    const numberOfTables = Number(req.body.number_of_tables);
    if (!Number.isSafeInteger(numberOfTables) || numberOfTables < 1) {
        return res.status(400).send('Please select at least one table.');
    }
    const dealerNotes = req.body.notes;
    const paid = req.body.paid;

    const rentDue = numberOfTables * tableRent;

    // read-only lookup: used for posted_by only. NOT used for the
    // table-availability or duplicate-RSVP checks — those are enforced
    // atomically against the live DB state below, not against data that
    // may be stale by the time this request is processed.
    const showDoc = await Show.findOne({ _id: showId });

    if (!showDoc) {
        res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        return;
    }

    const postedBy = showDoc.posted_by;

    let postedBySteve;
    let postedByJohn;
    let dealerListSteve;
    let dealerListJohn;

    if (postedBy == 'mayfieldmouse') {
        postedBySteve = true;
        dealerListSteve = true;
        postedByJohn = false;
    }
    if (postedBy == 'john bastone') {
        postedByJohn = true;
        dealerListJohn = true;
        postedBySteve = false;
    }

    // save rsvp to shows db
    const dealerRsvp = {
        name: dealerName,
        email: userEmail,
        number_of_tables: numberOfTables,
        notes: dealerNotes,
        paid: paid,
        rent_due: rentDue,
        posted_by_steve: postedBySteve,
        posted_by_john: postedByJohn
    };

    // Atomic, DB-checked update. The query condition — not a prior read —
    // is what decides whether this RSVP is allowed to go through:
    //   - number_of_tables_for_rent must have enough tables left
    //   - dealer_rsvp_list must not already contain this dealer's email
    // Both are checked and applied in a single write, so two concurrent
    // requests (two dealers racing for the last table, or the same
    // dealer double-submitting) can't both succeed.
    const show = await Show.findOneAndUpdate(
        {
            _id: showId,
            number_of_tables_for_rent: { $gte: numberOfTables },
            'dealer_rsvp_list.email': { $ne: userEmail }
        },
        {
            $inc: { number_of_tables_for_rent: -numberOfTables },
            $addToSet: { dealer_rsvp_list: dealerRsvp },
            // If this dealer was on the waiting list for this show, a
            // successful RSVP supersedes that entry — remove it in the
            // same atomic write so they never end up on both lists.
            $pull: { waiting_list: { email: userEmail } }
        },
        { new: true }
    );

    if (!show) {
        // Either there weren't enough tables left, or this dealer is
        // already on the list for this show. Figure out which, so we can
        // send them to the right place instead of silently failing.
        const containsDealer = showDoc.dealer_rsvp_list.some((entry) => entry.email === userEmail);
        if (containsDealer) {
            res.redirect('/already-registered');
        } else {
            res.redirect('/show/' + showDoc._id);
        }
        return;
    }

    // save rsvp to dealers db
    const filter = { 
        email: userEmail 
    };

    const update = { 
        $set: {
            dealer_list_steve: dealerListSteve,
            dealer_list_john: dealerListJohn
        },    
        $push: {
            shows: { 
                id: showId,
                name: showName,
                city: showCity,
                state: showState,
                date: showDate,
                month: showMonth,
                day: showDay,
                year: showYear,
                number_of_tables: numberOfTables,
                notes: dealerNotes,
                paid: paid,
                rent_due: rentDue,
                posted_by: postedBy,
                posted_by_steve: postedBySteve,
                posted_by_john: postedByJohn
            }
        } 
    };

    // const options = { 
    //     new: true
    // };

    Dealer.findOneAndUpdate(filter, update)
        .catch((err) =>{
            console.log(err);
            res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
        });

    // save to rsvp collection
    const rsvp = new Rsvp({
        name: user,
        show: showName,
        date: showDate,
        posted_by: postedBy,
        tables_rented: numberOfTables,
        rent_due: rentDue,
        createdAt: new Date()
    });

    await rsvp.save()
            .catch((err) => {
                console.log(err);
                res.render('error', {userName: req.oidc.user.name, userEmail: req.oidc.user.email});
            });
    
    // Only a successful reservation reaches this point, including a booking for the last table.
    const { senderEmail, payment, cancel, steps, portal } = reservationInstructions(postedBySteve);
    const tables = numberOfTables === 1 ? '1 table' : numberOfTables + ' tables';
    const event = show.name + ' on ' + show.date;
    const lines = [
        'Your reservation is confirmed!',
        'Thanks, ' + user + '! You have reserved ' + tables + ' for ' + event + '.',
        payment, cancel, steps, portal,
        'Please check the show listing for load-in details. See you at the show!',
        'Steve & John'
    ];
    const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await transporter.sendMail({
        from: senderEmail, to: userEmail,
        subject: 'CONFIRMED — ' + tables + ' reserved for ' + show.name + ' — ' + show.date,
        text: lines.join('\n\n'),
        html: lines.map(line => {
            if (line === portal) return '<p><a href="' + portal + '">Open My RSVPs</a></p>';
            if (line === lines[0]) return '<h2>' + escape(line) + '</h2>';
            if (line === cancel || line === lines[1]) return '<p><strong>' + escape(line) + '</strong></p>';
            return '<p>' + escape(line) + '</p>';
        }).join('')
    }).catch(console.error);

    // data for confirmation message
    const dataObject = {
        name: user,
        image: userImage,
        email: userEmail,
        id: showId,
        name: showName,
        date: showDate,
        rentDue: rentDue,
        posted_by_steve: postedBySteve,
        posted_by_john: postedByJohn,
    };    

    res.render('rsvp-confirmation', dataObject);
};

// Inventory and the original table count belong to the show. The dealer copy can lag.
class EditError extends Error {}
const stale = 'This reservation has changed. Reopen it to check the latest table count before saving.';
const paidLock = 'Paid reservations are locked. Please contact the show organizer to change your tables.';
const validKey = v => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v);

function editProblem(req, res, next, error) {
    if (!(error instanceof EditError)) return next(error);
    const back = req.baseUrl === '/admin' && validKey(req.body.id)
        ? '/admin/rsvp-list/' + req.body.id : '/my-rsvps';
    return res.status(409).render('edit-rsvp', { editError: error.message, back,
        name: req.session.name, image: req.session.image, email: req.session.email });
}

async function readBooking(req, session = null) {
    const { id, rsvp_id: key } = req.body;
    const admin = req.baseUrl === '/admin';
    if (!validKey(id) || !validKey(key)) throw new EditError(stale);
    const show = await Show.findById(id).session(session).lean();
    const row = show?.dealer_rsvp_list.find(r => String(r._id) === key);
    const owner = req.oidc?.user?.email || req.session.email;
    if (!row || (!admin && (!owner || row.email !== owner))) throw new EditError(stale);
    const dealer = row.email ? await Dealer.findOne({email: row.email}).session(session).lean() : null;
    const copies = dealer?.shows.filter(s => s.id === id) || [];
    if (row.paid || copies.some(s => s.paid)) throw new EditError(paidLock);
    if (copies.length > 1 || (!admin && !copies.length)) {
        throw new EditError('We could not match this reservation to one dealer entry. Please contact the show organizer.');
    }
    const current = row.number_of_tables;
    if (!Number.isSafeInteger(current) || current < 0) throw new EditError(stale);
    const free = Math.max(0, show.number_of_tables_for_rent ?? 0);
    const limit = show.max_tables_per_dealer ?? current + free;
    const max = Math.max(current, Math.min(limit, current + free));
    const reason = free === 0 ? 'This show is sold out.' : 'You’re at the dealer limit.';
    const tableHelp = max > current ? 'You can reserve up to ' + max + ' in total right now.' :
        reason + (current > 1 ? ' You can still reduce your reservation.' : ' No additional tables are available to you.');
    return { show, row, dealer, copy: copies[0], current, max, tableHelp, admin };
}

exports.show_edit_rsvp_page = async (req, res, next) => {
    try {
        const {show, row, max, tableHelp} = await readBooking(req);
        return res.render('edit-rsvp', {
            name: req.session.name, image: req.session.image, email: row.email,
            rsvpId: String(row._id), dealerShow: row, show: helperFunctions.createShowObject(show),
            maxTablesPerDealer: max, tableHelp
        });
    } catch (error) { return editProblem(req, res, next, error); }
};

exports.update_rsvp = async (req, res, next) => {
    const bookings = require('./dealerController');
    const admin = req.baseUrl === '/admin';
    if (admin && !bookings.isShowAdmin(req)) return res.sendStatus(403);
    const {id, notes} = req.body;
    const count = Number(req.body.number_of_tables);
    try {
        if (!Number.isSafeInteger(count) || count < 1) {
            throw new EditError('Enter a whole number of tables, at least 1. To cancel, use Delete in My RSVPs.');
        }
        // Recheck availability on transaction retries. Never send email inside a retry.
        const result = await Show.db.transaction(async session => {
            const {show, row, dealer, copy, current, max, tableHelp} = await readBooking(req, session);
            if (Number(req.body.old_number_of_tables) !== current) throw new EditError(stale);
            if (count > max) throw new EditError('Your change was not saved. ' + tableHelp + ' Reopen the reservation to try again.');
            const released = current - count;
            const rate = show.table_rent;
            if (released && (!Number.isFinite(rate) || rate < 0)) {
                throw new EditError('Please contact the organizer to verify the table rent before changing this reservation.');
            }
            // Apply only the difference so an existing fixed discount survives an edit.
            const oldRent = row.rent_due ?? current * rate;
            const rent = released ? Math.max(0, Math.round((oldRent - released * rate) * 100) / 100) : oldRent;
            if (!Number.isFinite(rent)) throw new EditError('Please contact the organizer to confirm the table rent.');
            const match = {_id: row._id, number_of_tables: current, paid: {$ne: true}};
            const filter = {_id: id, dealer_rsvp_list: {$elemMatch: match}};
            if (released < 0) filter.number_of_tables_for_rent = {$gte: -released};
            const updated = await Show.findOneAndUpdate(filter, {
                $set: {'dealer_rsvp_list.$.number_of_tables': count,
                       'dealer_rsvp_list.$.notes': notes ?? row.notes,
                       'dealer_rsvp_list.$.rent_due': rent},
                $inc: {number_of_tables_for_rent: released}
            }, {new: true, session});
            if (!updated) throw new EditError(stale);
            if (copy) {
                const saved = await Dealer.updateOne({_id: dealer._id,
                    shows: {$elemMatch: {_id: copy._id, id, paid: {$ne: true}}}},
                    {$set: {'shows.$.number_of_tables': count, 'shows.$.notes': notes ?? row.notes,
                            'shows.$.rent_due': rent}}, {session});
                if (saved.matchedCount !== 1) throw new EditError(stale);
            }
            return {updated, released, email: row.email, previous: current, rent};
        });
        // Only a committed quantity change should generate a dealer email.
        const notices = [];
        if (result.released !== 0 && result.email) {
            notices.push(sendTableUpdate(result.updated, result.email, result.previous, count, result.rent));
        }
        if (result.released > 0) notices.push(bookings.notifyOpening(result.updated, result.released));
        for (const notice of await Promise.allSettled(notices)) {
            if (notice.status === 'rejected') console.error('Reservation notification failed', id, notice.reason?.code);
        }
        if (admin) {
            req.flash('rsvpUpdated', 'RSVP has been updated.');
            return res.redirect('/admin/rsvp-list/' + id);
        }
        return next();
    } catch (error) { return editProblem(req, res, next, error); }
};

exports.render_update_confirmation = (req, res) => {
    res.render('update-confirmation', {
        name: req.session.name,
        image: req.session.image
    });
}
