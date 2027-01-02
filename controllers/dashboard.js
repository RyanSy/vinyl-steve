const moment = require('moment');
const money = cents => (cents / 100).toLocaleString('en-US', {style:'currency',currency:'USD',minimumFractionDigits:cents%100?2:0});
const cents = value => Math.round(value * 100);

exports.classic = (req, res, role) => {
    const key = 'vs_' + role;
    res.set('Cache-Control','private, no-store');
    if (['classic','new'].includes(req.query.view)) {
        res.cookie(key, req.query.view, {maxAge:31536000000,httpOnly:true,sameSite:'lax',secure:req.secure});
        return req.query.view === 'classic';
    }
    return req.cookies?.[key] === 'classic';
};

exports.dealer = data => {
    let due=0, unknown=0;
    for (const show of data.shows) {
        const known=Number.isFinite(show.rent_due);
        show.tableLabel=show.number_of_tables===1?'table':'tables';
        show.amount=known ? money(cents(show.rent_due)) : '';
        if (!show.paid) {
            if (known) due+=cents(show.rent_due);
            else unknown++;
        }
    }
    return {...data, first:data.shows[0], due:money(due), unknown,
        firstName:data.name.trim().split(/\s+/)[0] || 'Dealer'};
};

exports.admin = (data,docs) => {
    const waiting=new Map(docs.map(d=>[String(d._id),d.waiting_list?.length || 0]));
    let taken=0, open=0, queue=0, paid=0, due=0, sold=0, unknown=0;
    for (const show of data.shows) {
        const left=Math.max(0,show.number_of_tables_for_rent || 0);
        const capacity=left+show.tables_rented;
        let collected=0, balance=0, missing=0;
        for(const row of show.dealer_rsvp_list) {
            if(!Number.isFinite(row.rent_due)) { missing++; continue; }
            if(row.paid) collected+=cents(row.rent_due);
            else balance+=cents(row.rent_due);
        }
        Object.assign(show,{left,capacity,percent:capacity?Math.round(100*show.tables_rented/capacity):0,
            waiting:waiting.get(String(show.id)) || 0, paidTotal:money(collected), balance:money(balance),missing});
        taken+=show.tables_rented; open+=left; queue+=show.waiting; paid+=collected;
        due+=balance; unknown+=missing; if(!left)sold++;
    }
    return {...data,first:data.shows[0], taken,open,queue,sold,unknown,total:taken+open,
        paidTotal:money(paid),balance:money(due),gross:money(paid+due)};
};

// Older reservation/cancellation records contain only names; link exact, unique
// matches, and never use a name fallback when an event has a recorded email.
function linkActivityDealers(activity, dealers, excludedIds) {
    const normalize = value => typeof value === 'string'
        ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
    const byEmail = new Map(), byName = new Map();
    const add = (index, key, id) => {
        if (!key) return;
        if (!index.has(key)) index.set(key, new Set());
        index.get(key).add(id);
    };
    for (const dealer of dealers) {
        const id = String(dealer._id);
        add(byEmail, normalize(dealer.email), id);
        add(byName, normalize(dealer.name), id);
        add(byName, normalize([dealer.first_name, dealer.last_name].filter(Boolean).join(' ')), id);
    }
    for (const row of activity) {
        if (row.dealerId) continue;
        const email = normalize(row.dealerEmail);
        const matches = email ? byEmail.get(email) : byName.get(normalize(row.dealer));
        if (matches?.size === 1) {
            const id = matches.values().next().value;
            if (!excludedIds.has(id)) row.dealerId = id;
        }
    }
}

// Page across organizer-scoped logs and dealer signups with a stable timestamp/id cursor.
exports.activity = async (owners, cursor) => {
    const pageSize = 25;
    const canViewHistory = owners.includes('mayfieldmouse');
    const Dealer = require('../models/dealer');
    const excludedIds = (process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '')
        .split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/i.test(id));
    const match = typeof cursor === 'string' && /^(older|newer)-(\d{1,13})-([0-9a-f]{24})$/.exec(cursor);
    const newer = match && match[1] === 'newer';
    const direction = newer ? 1 : -1;
    const op = newer ? '$gt' : '$lt';
    const read = async (model, key, label) => {
        const filter = { posted_by: { $in: owners }, [key]: { $type: 'date' } };
        if (match) {
            const when = new Date(Number(match[2]));
            filter.$or = [{ [key]: { [op]: when } }, { [key]: when, _id: { [op]: match[3] } }];
        }
        const rows = await model.find(filter).select('name email show date ' + key + (label === 'PAID' ? ' method rent_due' : label ? '' : ' action'))
            .sort({ [key]: direction, _id: direction }).limit(pageSize + 1).maxTimeMS(2500).lean();
        return rows.map(row => ({
            show: row.show, date: row.date, when: row[key], id: String(row._id),
            dealer: row.name?.trim() || 'Name not recorded',
            dealerEmail: canViewHistory ? row.email : undefined,
            label: label || (row.action === 'joined' ? 'Joined waiting list' : 'Left waiting list'),
            isPayment: label === 'PAID',
            paymentDetail: label === 'PAID' ? paymentDetail(row.rent_due, row.method) : undefined
        }));
    };
    const readSignups = async () => {
        const ObjectId = require('mongoose').Types.ObjectId;
        // Match the existing admin dealer directory's visibility and opt-outs.
        const scope = owners.includes('john bastone')
            ? { dealer_list_john: true }
            : { _id: { $nin: excludedIds.map(id => new ObjectId(id)) } };
        // Dealer documents have no createdAt field. ObjectId stores their creation
        // timestamp, so historical signups can be shown without a data migration.
        const pipeline = [
            { $match: scope },
            { $project: { name: 1, first_name: 1, last_name: 1, city: 1, state: 1, when: { $toDate: '$_id' } } }
        ];
        if (match) {
            const when = new Date(Number(match[2]));
            pipeline.push({ $match: { $or: [
                { when: { [op]: when } },
                { when, _id: { [op]: new ObjectId(match[3]) } }
            ] } });
        }
        pipeline.push({ $sort: { when: direction, _id: direction } }, { $limit: pageSize + 1 });
        const signups = await Dealer.aggregate(pipeline).option({ maxTimeMS: 2500 });
        return signups.map(row => ({
            show: 'VinylSteve', date: 'Dealer list · ' + ([row.city, row.state]
                .map(value => typeof value === 'string' ? value.trim() : '')
                .filter(Boolean).join(', ') || 'Location not provided'),
            when: row.when, id: String(row._id),
            dealer: row.name?.trim() || [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Name not recorded',
            dealerId: canViewHistory ? String(row._id) : undefined,
            label: 'New dealer signup'
        }));
    };
    function paymentDetail(rent, method) {
        return [Number.isFinite(rent) ? money(cents(rent)) + ' table rent' : '', method]
            .filter(Boolean).join(' · ');
    }

    // Existing successful PayPal/Venmo checkouts have receipt timestamps.
    // PayPal booking and reconciliation both restrict receipts to Steve's
    // shows; never expose those receipts to another organizer's dashboard.
    const readWalletPayments = async () => {
        if (!owners.includes('mayfieldmouse')) return [];
        const Show = require('../models/show');
        const filter = {
            paidAt: { $type: 'date' }, capture: { $type: 'string', $ne: '' },
            rsvp: { $regex: '^[0-9a-f]{24}$' }
        };
        if (match) {
            const when = new Date(Number(match[2]));
            filter.$or = [{ paidAt: { [op]: when } }, { paidAt: when, rsvp: { [op]: match[3] } }];
        }
        const receipts = await Show.db.collection('paypal_orders').find(filter, {
            projection: { name: 1, email: 1, title: 1, paidAt: 1, rsvp: 1, rent: 1, method: 1 },
            maxTimeMS: 2500
        }).sort({ paidAt: direction, rsvp: direction }).limit(pageSize + 1).toArray();
        return receipts.map(row => {
            const title = typeof row.title === 'string' ? row.title : '';
            const parts = /^(.*) (\d{4}-\d{2}-\d{2})$/.exec(title);
            return {
                show: parts ? parts[1] : title || 'Record Riot',
                date: parts ? parts[2] : '', when: row.paidAt, id: row.rsvp,
                dealer: row.name?.trim() || 'Name not recorded', dealerEmail: row.email,
                label: 'PAID', isPayment: true,
                paymentDetail: paymentDetail(row.rent, row.method === 'Venmo' ? 'Venmo' : 'PayPal')
            };
        });
    };
    const groups = await Promise.all([
        read(require('../models/rsvp'), 'createdAt', 'Reservation'),
        read(require('../models/cancellation'), 'canceledOn', 'Cancellation'),
        read(require('../models/waitlistEvent'), 'eventAt'),
        read(require('../models/paymentEvent'), 'paidAt', 'PAID'),
        readWalletPayments(),
        readSignups()
    ]);
    const rows = groups.flat().sort((a,b) => direction * (a.when - b.when || a.id.localeCompare(b.id)));
    const activity = rows.slice(0, pageSize);
    if (newer) activity.reverse();
    if (canViewHistory && activity.some(row => !row.dealerId)) {
        try {
            // Include excluded accounts in uniqueness checking, then suppress their links.
            const dealers = await Dealer.find({}).select('name first_name last_name email')
                .maxTimeMS(2500).lean();
            linkActivityDealers(activity, dealers, new Set(excludedIds.map(id => id.toLowerCase())));
        } catch { /* Keep activity visible even if history matching is temporarily unavailable. */ }
    }
    for (const row of activity) delete row.dealerEmail;
    const format = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', month:'short', day:'numeric', year:'numeric',
        hour:'numeric', minute:'2-digit', timeZoneName:'short'
    });
    for (const row of activity) row.day = format.format(row.when);
    const token = row => row.when.getTime() + '-' + row.id;
    const more = rows.length > pageSize;
    // Reuse the organizer-scoped, sorted activity feed; do not shorten the desktop page.
    const mobileRows = activity.map(row => ({
        ...row, token: token(row),
        kind: row.isPayment ? 'paid' : row.label === 'Cancellation' ? 'cancellation' :
            row.label === 'New dealer signup' ? 'signup' : row.label === 'Reservation' ?
                'reservation' : 'waitlist'
    }));
    return {
        activity, browsing: !!match,
        mobileActivity: mobileRows.slice(0, match ? pageSize : 10),
        mobileAdditional: match ? [] : mobileRows.slice(10),
        older: activity.length && (newer || more) ? 'older-' + token(activity[activity.length-1]) : null,
        newer: activity.length && (newer ? more : match) ? 'newer-' + token(activity[0]) : null
    };
};


