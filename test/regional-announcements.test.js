'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {statesFor,normalizeState,planAudience,eligibleAudience,countsByState,validatePublicationURL,isBookable,makeEmail}=require('../util/regionalAnnouncements');
const {readBrevoDealerList}=require('../util/brevoDealerList');
test('approved groups and South Street exception',()=>{
 const routes={VA:['VA','MD','NC'],MD:['MD','VA'],NC:['NC','VA'],NY:['NY','NJ'],NJ:['NJ','NY'],CT:['CT','MA'],MA:['MA','CT'],OH:['OH'],PA:['PA'],DE:['DE']};
 for(const [state,expected] of Object.entries(routes)) assert.deepEqual(statesFor({state}),expected);
 assert.deepEqual(statesFor({state:'PA',name:'South Street Record Riot'}),['PA','NJ']);
 assert.deepEqual(statesFor({state:'PA',city:'Philadelphia',name:'Other Record Riot'}),['PA']);
 assert.deepEqual(statesFor({state:'PA',city:'Philadelphia',name:'Philadelphia Record Riot',address:'506 South Street'}),['PA','NJ']);
 assert.deepEqual(statesFor({state:'NY',city:'Buffalo'}),['NY','NJ']);
 assert.equal(normalizeState(' New   York '),'NY'); assert.equal(normalizeState('n.j.'),'NJ');
 assert.deepEqual(statesFor({state:'unknown'}),[]);
});
test('deduplicate email, normalize states, reject opt-outs, ambiguity and missing locations',()=>{
 const dealers=[{_id:1,email:' A@EXAMPLE.COM ',state:'Virginia'},{_id:2,email:'a@example.com',state:'VA'},{_id:3,email:'b@example.com',state:'Maryland'},{_id:4,email:'c@example.com',state:'NC'},{_id:5,email:'c@example.com',state:'NJ'},{_id:6,email:'d@example.com',state:'VA'},{_id:7,email:'d@example.com',state:'VA',dealer_list_steve:false},{_id:8,email:'e@example.com',state:'NY'},{_id:9,email:'f@example.com',state:''},{_id:10,email:'g@example.com',state:'MD'},{_id:11,email:'invalid',state:'MD'}];
 const plan=planAudience(dealers,['VA','MD','NC'],['10']);
 assert.deepEqual([...plan.candidates],[['a@example.com','VA'],['b@example.com','MD']]);
 assert.equal(plan.suppressed,2); assert.equal(plan.conflictingState,1);assert.equal(plan.missingState,1);assert.equal(plan.missingEmail,1);
 const eligible=eligibleAudience(plan.candidates,[{email:'a@example.com',emailBlacklisted:false},{email:'b@example.com',emailBlacklisted:true},{email:'other@example.com',emailBlacklisted:false}]);
 assert.deepEqual([...eligible],[['a@example.com','VA']]);
 assert.deepEqual(countsByState(plan.candidates,eligible,['VA','MD']),[{state:'VA',candidates:1,eligible:1},{state:'MD',candidates:1,eligible:0}]);
 assert.equal(eligibleAudience(plan.candidates,[{email:'a@example.com'}]).size,0);
 assert.equal(eligibleAudience(plan.candidates,[{email:'a@example.com',emailBlacklisted:false},{email:'a@example.com',emailBlacklisted:true}]).size,0);
});
test('publication links are strictly HTTPS and from intended services',()=>{
 assert.equal(validatePublicationURL('https://www.eventbrite.com/e/record-riot-tickets-123','eventbrite'),'https://www.eventbrite.com/e/record-riot-tickets-123');
 assert.equal(validatePublicationURL('https://www.facebook.com/events/123','facebook'),'https://www.facebook.com/events/123');
 assert.equal(validatePublicationURL('https://www.recordshowmania.com/show/123','recordshowmania'),'https://www.recordshowmania.com/show/123');
 for(const url of ['http://facebook.com/events/123','https://facebook.com.evil.example/events/123','javascript:alert(1)','https://facebook.com/','https://evil@facebook.com/events/123']) assert.equal(validatePublicationURL(url,'facebook'),null);
 assert.equal(validatePublicationURL('','eventbrite'),'');assert.equal(validatePublicationURL('https://www.eventbrite.com/o/123','eventbrite'),null);
});
test('bookability is fail closed',()=>{
 const show={_id:'a'.repeat(24),name:'Test Record Riot',city:'Richmond',state:'VA',date:'2027-01-16',rsvp:true,number_of_tables_for_rent:5,max_tables_per_dealer:3};
 assert.equal(isBookable(show,'2027-01-05'),true);
 for(const patch of [{rsvp:false},{number_of_tables_for_rent:0},{max_tables_per_dealer:0},{date:'2027-01-05'},{date:'2026-01-05'}]) assert.equal(isBookable({...show,...patch},'2027-01-05'),false);
 assert.equal(makeEmail(show).url,'https://www.vinylsteve.com/show/'+show._id);
 assert.match(makeEmail(show).date,/Saturday, January 16, 2027/);
});
test('Brevo list is read-only and paginated; missing config and failures fail closed',async()=>{
 assert.equal(await readBrevoDealerList({}),null);
 let calls=[];const fetchImpl=async(url,options)=>{calls.push({url:String(url),method:options.method});assert.equal(options.headers['api-key'],'fake');return {ok:true,json:async()=>({contacts:calls.length===1?Array.from({length:500},(_,i)=>({email:`t${i}@example.com`,emailBlacklisted:false})): [{email:'last@example.com',emailBlacklisted:false}]})};};
 const contacts=await readBrevoDealerList({key:'fake',listId:'9',fetchImpl});assert.equal(contacts.length,501);assert.equal(calls.length,2);assert.match(calls[1].url,/offset=500/);assert.ok(calls.every(c=>c.method==='GET'));
 await assert.rejects(readBrevoDealerList({key:'fake',listId:'9',fetchImpl:async()=>({ok:false})}),/unavailable/);
});
