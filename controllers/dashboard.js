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

// Page across the three organizer-scoped logs with a stable timestamp/id cursor.
exports.activity = async (owners, cursor) => {
    const pageSize = 25;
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
        const rows = await model.find(filter).select('name show date ' + key + (label ? '' : ' action'))
            .sort({ [key]: direction, _id: direction }).limit(pageSize + 1).maxTimeMS(2500).lean();
        return rows.map(row => ({
            show: row.show, date: row.date, when: row[key], id: String(row._id),
            dealer: row.name?.trim() || 'Name not recorded',
            label: label || (row.action === 'joined' ? 'Joined waiting list' : 'Left waiting list')
        }));
    };
    const groups = await Promise.all([
        read(require('../models/rsvp'), 'createdAt', 'Reservation'),
        read(require('../models/cancellation'), 'canceledOn', 'Cancellation'),
        read(require('../models/waitlistEvent'), 'eventAt')
    ]);
    const rows = groups.flat().sort((a,b) => direction * (a.when - b.when || a.id.localeCompare(b.id)));
    const activity = rows.slice(0, pageSize);
    if (newer) activity.reverse();
    const format = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', month:'short', day:'numeric', year:'numeric',
        hour:'numeric', minute:'2-digit', timeZoneName:'short'
    });
    for (const row of activity) row.day = format.format(row.when);
    const token = row => row.when.getTime() + '-' + row.id;
    const more = rows.length > pageSize;
    return {
        activity, browsing: !!match,
        older: activity.length && (newer || more) ? 'older-' + token(activity[activity.length-1]) : null,
        newer: activity.length && (newer ? more : match) ? 'newer-' + token(activity[0]) : null
    };
};
