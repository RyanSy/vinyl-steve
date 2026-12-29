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

// Read the same organizer's existing booking logs only. No payment events are inferred.
exports.activity = async docs => {
    const owners=[...new Set(docs.map(d=>d.posted_by).filter(Boolean))];
    if (!owners.length) return [];
    const recent = async (model,key,label) => {
        const rows=await model.find({posted_by:{$in:owners},[key]:{$gte:new Date(Date.now()-7*86400000)}})
            .select('show date '+key+(label==='Reservation'?' name':label?'':' action')).sort({[key]:-1}).limit(5).maxTimeMS(1500).lean();
        return rows.map(r=>({show:r.show,date:r.date,when:r[key],
            label:label==='Reservation' && r.name?.trim() ? 'Reservation · '+r.name.trim() :
                label || (r.action==='joined'?'Joined waiting list':'Left waiting list')}));
    };
    const groups=await Promise.all([recent(require('../models/rsvp'),'createdAt','Reservation'),
        recent(require('../models/cancellation'),'canceledOn','Cancellation'),
        recent(require('../models/waitlistEvent'),'eventAt')]);
    return groups.flat().sort((a,b)=>b.when-a.when).slice(0,5)
        .map(r=>({...r,day:moment(r.when).format('MMM D')}));
};
