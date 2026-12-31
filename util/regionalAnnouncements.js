'use strict';
const STATE_NAMES = 'AL:Alabama|AK:Alaska|AZ:Arizona|AR:Arkansas|CA:California|CO:Colorado|CT:Connecticut|DE:Delaware|DC:District of Columbia|FL:Florida|GA:Georgia|HI:Hawaii|ID:Idaho|IL:Illinois|IN:Indiana|IA:Iowa|KS:Kansas|KY:Kentucky|LA:Louisiana|ME:Maine|MD:Maryland|MA:Massachusetts|MI:Michigan|MN:Minnesota|MS:Mississippi|MO:Missouri|MT:Montana|NE:Nebraska|NV:Nevada|NH:New Hampshire|NJ:New Jersey|NM:New Mexico|NY:New York|NC:North Carolina|ND:North Dakota|OH:Ohio|OK:Oklahoma|OR:Oregon|PA:Pennsylvania|RI:Rhode Island|SC:South Carolina|SD:South Dakota|TN:Tennessee|TX:Texas|UT:Utah|VT:Vermont|VA:Virginia|WA:Washington|WV:West Virginia|WI:Wisconsin|WY:Wyoming';
const stateNames = new Map();
for (const entry of STATE_NAMES.split('|')) { const [code,name] = entry.split(':'); stateNames.set(code.toLowerCase(), code); stateNames.set(name.toLowerCase(),code); }
const normalizeState = value => typeof value === 'string' ? stateNames.get(value.trim().replace(/\./g,'').replace(/\s+/g,' ').toLowerCase()) || null : null;
const normalizeEmail = value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? value.trim().toLowerCase() : null;
const groups = { VA:['VA','MD','NC'], MD:['MD','VA'], NC:['NC','VA'], NY:['NY','NJ'], NJ:['NJ','NY'], CT:['CT','MA'], MA:['MA','CT'] };
function statesFor(show) {
  const state = normalizeState(show.state);
  if (!state) return [];
  // Match the named show, not every Philadelphia show or an unrelated street address.
  if (state === 'PA' && (/\bsouth\s+(?:street|st\.?)\b/i.test(show.name || '') || (/^philadelphia$/i.test(String(show.city || '').trim()) && /\bsouth\s+(?:street|st\.?)\b/i.test([show.venue,show.address].filter(Boolean).join(' '))))) return ['PA','NJ'];
  return groups[state] ? [...groups[state]] : [state];
}
function planAudience(dealers, states, excludedIds = []) {
  const wanted = new Set(states); const excluded = new Set(excludedIds.map(String));
  const rows = new Map(); let missingEmail = 0;
  for (const dealer of dealers) {
    const email = normalizeEmail(dealer.email);
    if (!email) { missingEmail++; continue; }
    const state = normalizeState(dealer.state);
    const item = rows.get(email) || { states:new Set(), unknown:false, blocked:false };
    if (state) item.states.add(state); else item.unknown = true;
    // An explicit suppression on any duplicate record takes precedence.
    if (excluded.has(String(dealer._id)) || dealer.dealer_list_steve === false) item.blocked = true;
    rows.set(email,item);
  }
  const candidates = new Map(); let missingState=0, conflictingState=0, suppressed=0;
  for (const [email, item] of rows) {
    if (item.blocked) { suppressed++; continue; }
    if (item.states.size > 1) { conflictingState++; continue; }
    if (item.unknown || item.states.size !== 1) { missingState++; continue; }
    const state = [...item.states][0];
    if (wanted.has(state)) candidates.set(email,state);
  }
  return {candidates, missingEmail, missingState, conflictingState, suppressed};
}
function eligibleAudience(candidates, contacts) {
  const allowed = new Map(); const blocked = new Set();
  for (const contact of contacts) {
    const email = normalizeEmail(contact.email);
    if (!email) continue;
    if (contact.emailBlacklisted !== false) blocked.add(email);
    else if (candidates.has(email)) allowed.set(email,candidates.get(email));
  }
  for (const email of blocked) allowed.delete(email);
  return allowed;
}
function countsByState(candidates, eligible, states) {
  return states.map(state => ({state, candidates:[...candidates.values()].filter(s=>s===state).length,
    eligible:eligible ? [...eligible.values()].filter(s=>s===state).length : null}));
}
function validatePublicationURL(value, source) {
  if (typeof value !== 'string' || value.length > 1000) return null;
  const raw = value.trim(); if (!raw) return '';
  let url; try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname === '/') return null;
  const host = url.hostname.toLowerCase();
  const domain = source === 'eventbrite' ? 'eventbrite.com' : source === 'facebook' ? 'facebook.com' : source === 'recordshowmania' ? 'recordshowmania.com' : '';
  if (!domain || !(host === domain || host.endsWith('.'+domain))) return null;
  if (source === 'eventbrite' && !/^\/e\//.test(url.pathname)) return null;
  if (source === 'facebook' && !/^\/events\//.test(url.pathname)) return null;
  // A supplied URL is evidence for manual review, never automatic proof of publication.
  return url.href;
}
function isBookable(show, today) {
  return !!show && /^\d{4}-\d{2}-\d{2}$/.test(show.date || '') && show.date > today && show.rsvp === true &&
    Number.isInteger(show.number_of_tables_for_rent) && show.number_of_tables_for_rent > 0 &&
    Number.isInteger(show.max_tables_per_dealer) && show.max_tables_per_dealer > 0;
}
function makeEmail(show) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(show.date || '') ? new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric',timeZone:'UTC'}).format(new Date(show.date+'T12:00:00Z')) : show.date;
  return {subject:`NEW RECORD RIOT! ${show.city || show.name}, ${normalizeState(show.state) || ''} — Reserve your space!`,
    title:show.name, date, address:[show.venue,show.address,show.city,normalizeState(show.state),show.zip].filter(Boolean).join(', '),
    url:`https://www.vinylsteve.com/show/${String(show._id)}`};
}
module.exports={normalizeState,normalizeEmail,statesFor,planAudience,eligibleAudience,countsByState,validatePublicationURL,isBookable,makeEmail};
