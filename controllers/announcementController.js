'use strict';
const crypto = require('node:crypto');
const Show = require('../models/show');
const Dealer = require('../models/dealer');
const {statesFor,planAudience,eligibleAudience,countsByState,validatePublicationURL,isBookable,makeEmail} = require('../util/regionalAnnouncements');
const {readBrevoDealerList} = require('../util/brevoDealerList');
const OWNERS=['mayfieldmouse','ryan sy'];
// Match Steve's existing dashboard scope. John's separate dealer directory is not a marketing-consent source.
const ADMINS=new Set(['clubmekon@gmail.com','recordriots@gmail.com','ryanb.sy@gmail.com']);
const sources=['eventbrite','facebook','recordshowmania'];
const today=()=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/New_York'}).format(new Date());
const validId=id=>typeof id==='string' && /^[0-9a-f]{24}$/i.test(id);
const permitted=req=>ADMINS.has(req.oidc?.user?.email);
const findShow=(id,date)=>Show.findOne({_id:id,posted_by:{$in:OWNERS},date:{$gt:date},rsvp:true}).lean();
const draftCollection=()=>Show.db.collection('regional_announcement_drafts');
function readToken(req) {
  if (!req.session.announcementToken) req.session.announcementToken=crypto.randomBytes(32).toString('hex');
  return req.session.announcementToken;
}
exports.preview=async(req,res,next)=>{
  if (!permitted(req)) return res.sendStatus(403);
  res.set('Cache-Control','private, no-store');
  try {
    const date=today();
    const data={title:'Regional dealer announcements',csrf:readToken(req), shows:await Show.find({posted_by:{$in:OWNERS},date:{$gt:date},rsvp:true}).select('name date city state').sort({date:1,name:1}).lean()};
    data.shows=data.shows.map(show=>({id:String(show._id),label:`${show.date} · ${show.name} · ${show.city || ''}, ${show.state || ''}`,selected:String(show._id)===req.query.show}));
    if (req.query.show!==undefined) {
      if (!validId(req.query.show)) return res.sendStatus(400);
      const show=await findShow(req.query.show,date);
      if (!show) return res.sendStatus(404);
      const states=statesFor(show);
      const dealers=await Dealer.find({}).select('_id email state dealer_list_steve').lean();
      const excluded=(process.env.STEVE_DEALER_LIST_EXCLUDE_IDS || '').split(',').map(x=>x.trim()).filter(validId);
      const plan=planAudience(dealers,states,excluded); let eligible=null; let marketingStatus='Not connected. No marketing audience has been verified.';
      try {
        const contacts=await readBrevoDealerList({key:process.env.BREVO_MARKETING_API_KEY,listId:process.env.BREVO_DEALER_MARKETING_LIST_ID});
        if (contacts!==null) {eligible=eligibleAudience(plan.candidates,contacts);marketingStatus='Brevo dealer marketing list checked for subscribed, non-blacklisted contacts.';}
      } catch {marketingStatus='Brevo list unavailable. Marketing eligibility is not verified.';}
      const draft=await draftCollection().findOne({_id:String(show._id)}) || {links:{},confirmed:{}};
      const checks=sources.map(source=>({source,label:{eventbrite:'Eventbrite',facebook:'Facebook event',recordshowmania:'Record Show Mania'}[source],url:draft.links?.[source] || '',checked:draft.confirmed?.[source]===true}));
      const bookable=isBookable(show,date);
      const ready=bookable && states.length>0 && checks.every(check=>check.url && check.checked) && eligible!==null && eligible.size>0;
      Object.assign(data,{selected:true,id:String(show._id),email:makeEmail(show),states:states.join(' + ') || 'No recognized state',counts:countsByState(plan.candidates,eligible,states),candidateCount:plan.candidates.size,eligibleCount:eligible===null?'Not verified':eligible.size,marketingStatus,
        missingState:plan.missingState,missingEmail:plan.missingEmail,conflictingState:plan.conflictingState,suppressed:plan.suppressed,checks,bookable,ready,saved:req.query.saved==='1'});
    }
    return res.render('regional-announcements',data);
  } catch(err) {return next(err);}
};
exports.saveChecklist=async(req,res,next)=>{
  if (!permitted(req) || !req.session?.announcementToken || req.body?.csrf!==req.session.announcementToken) return res.sendStatus(403);
  const id=req.body?.show;
  if (!validId(id)) return res.sendStatus(400);
  try {
    if (!await findShow(id,today())) return res.sendStatus(404);
    const links={},confirmed={};
    for(const source of sources) {
      const value=validatePublicationURL(req.body[source] || '',source);
      if (value===null) return res.status(400).send('Use a valid HTTPS event URL for each publication. Return to the preview and check the links.');
      links[source]=value;confirmed[source]=!!value && req.body['confirmed_'+source]==='yes';
    }
    // Draft only. No external events, contacts, campaign or emails are modified.
    await draftCollection().updateOne({_id:id},{$set:{links,confirmed,updatedAt:new Date(),updatedBy:req.oidc.user.email}}, {upsert:true});
    return res.redirect('/admin/regional-announcements?show='+id+'&saved=1');
  } catch(err){return next(err);}
};
