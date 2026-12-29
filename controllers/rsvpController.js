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
    const senderEmail = postedBySteve ? '"Steve Gritzan" <steve@vinylsteve.com>' : '"John Bastone" <john@vinylsteve.com>';
    const tables = numberOfTables === 1 ? '1 table' : numberOfTables + ' tables';
    const event = show.name + ' on ' + show.date;
    const portal = 'https://www.vinylsteve.com/my-rsvps';
    const payment = postedBySteve
        ? 'We’ll collect your table rent in cash around 2 PM during the show unless you’ve already paid through VinylSteve. To pay in advance, open My RSVPs and choose Pay Rent. You can use a credit card, Venmo (when available) or PayPal.'
        : 'Please bring cash for your table rent. John collects it around 1:30 PM during the show.';
    const cancel = 'If your plans change, it’s your responsibility to cancel as soon as possible so another dealer can take the space.';
    const steps = 'Open My RSVPs, find this show, choose Delete and confirm.' +
        (postedBySteve ? ' If you’ve already paid, email recordriots@gmail.com to cancel.' : '');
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

exports.show_edit_rsvp_page = async (req, res) => {
    const id = req.body.id;
    const email = req.body.email;
    // show info from dealer db
    const dealer = await Dealer.findOne({ email: email});
    const dealerShows = dealer.shows;
    const dealerShow = await dealerShows.find(dealerShow => dealerShow.id === id);

    // show info from show db
    const show = await Show.findOne({ _id: id });
    const showObject = helperFunctions.createShowObject(show);
    const numberOfTablesForRent = show.number_of_tables_for_rent;
    const maxTablesPerDealer = show.max_tables_per_dealer;
    let tablesAvailable = true;
    if (numberOfTablesForRent == 0) {
        tablesAvailable = false;
    }

    res.render('edit-rsvp', {
        rsvpId: req.body.rsvp_id,
        name: req.session.name,
        image: req.session.image,
        email: email,
        dealerShow: dealerShow,
        show: showObject,
        maxTablesPerDealer: maxTablesPerDealer, 
        tablesAvailable: tablesAvailable
    });
}

exports.update_rsvp = async (req, res, next) => {
    const admin = req.baseUrl === '/admin';
    if (admin && !require('./dealerController').isShowAdmin(req)) return res.sendStatus(403);
    const { id, rsvp_id: rsvpId, notes } = req.body;
    const email = admin ? req.body.email : req.session.email;
    const previous = Number(req.body.old_number_of_tables);
    const count = Number(req.body.number_of_tables);
    const back = admin ? '/admin/rsvp-list/' + id : '/my-rsvps';
    if (!/^[a-f0-9]{24}$/i.test(id)) return res.sendStatus(400);
    if (!/^[a-f0-9]{24}$/i.test(rsvpId)) return res.redirect(back);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(previous) || previous < 0) {
        return res.sendStatus(400);
    }
    const match = { _id: rsvpId, number_of_tables: previous };
    if (!admin) {
        if (!email) return res.sendStatus(403);
        match.email = email;
        match.paid = { $ne: true };
    }
    const change = previous - count;
    const filter = { _id: id, dealer_rsvp_list: { $elemMatch: match } };
    if (change < 0) filter.number_of_tables_for_rent = { $gte: -change };
    try {
        const rentDue = count * Number(req.body.table_rent);
        const before = await Show.findOneAndUpdate(filter, {
            $set: {
                'dealer_rsvp_list.$.number_of_tables': count,
                'dealer_rsvp_list.$.notes': notes,
                'dealer_rsvp_list.$.rent_due': rentDue
            },
            $inc: { number_of_tables_for_rent: change }
        }, { new: false });
        if (!before) return res.status(409).send('Reservation or availability changed. Please refresh your reservations and try again.');
        const row = before.dealer_rsvp_list.find(r => String(r._id) === rsvpId);
        if (row.email) {
            await Dealer.updateOne({ email: row.email, 'shows.id': id }, { $set: {
                'shows.$.number_of_tables': count,
                'shows.$.notes': notes,
                'shows.$.rent_due': rentDue
            } });
        }
        if (admin) {
            req.flash('rsvpUpdated', 'RSVP has been updated.');
            return res.redirect(back);
        }
        return next();
    } catch (err) {
        return next(err);
    }
};

exports.render_update_confirmation = (req, res) => {
    res.render('update-confirmation', {
        name: req.session.name,
        image: req.session.image
    });
}
