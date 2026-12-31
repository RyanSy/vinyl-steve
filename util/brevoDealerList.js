'use strict';
// Only the configured, consented dealer marketing list is read. Never auto-import contacts.
async function readBrevoDealerList({key,listId,fetchImpl=globalThis.fetch}={}) {
  if (!key || !/^\d+$/.test(String(listId || '')) || Number(listId) < 1 || typeof fetchImpl !== 'function') return null;
  const limit=500, maxPages=50; const contacts=[];
  for(let page=0;page<maxPages;page++) {
    const url = new URL(`https://api.brevo.com/v3/contacts/lists/${listId}/contacts`);
    url.searchParams.set('limit', String(limit)); url.searchParams.set('offset',String(page*limit));
    const response=await fetchImpl(url,{method:'GET',headers:{'api-key':key,accept:'application/json'},signal:AbortSignal.timeout(8000),redirect:'error'});
    if (!response.ok) throw new Error('Brevo dealer list unavailable');
    const result=await response.json();
    if (!Array.isArray(result.contacts) || result.contacts.length>limit) throw new Error('Invalid Brevo list response');
    for (const c of result.contacts) contacts.push({email:c.email,emailBlacklisted:c.emailBlacklisted});
    if (result.contacts.length<limit) return contacts;
  }
  throw new Error('Brevo list exceeded the preview limit');
}
module.exports={readBrevoDealerList};
