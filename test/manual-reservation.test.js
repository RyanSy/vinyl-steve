const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const id = 'aaaaaaaaaaaaaaaaaaaaaaaa', dealerId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const email = 'test@example.test';
function harness({count=2, available=4, owner='mayfieldmouse', duplicate=false, dealerExists=true, mirrorFails=false, selected=true}={}) {
    let writes=[], flashes=[], transaction=0, status=0, redirect='', json;
    const show = { _id:id, name:'Test Show', city:'Test City', state:'NJ', date:'2099-01-10', rsvp:true,
        posted_by:owner, number_of_tables_for_rent:available, max_tables_per_dealer:3, table_rent:80,
        dealer_rsvp_list:duplicate?[{email:'TEST@example.test'}]:[], waiting_list:[{email}], };
    const dealer={_id:dealerId, name:'Actual Dealer', email, shows:[], dealer_list_steve:true};
    const chain = v => ({session(){return this},select(){return this},sort(){return this},limit(){return this},lean:async()=>v});
    const Show = { findOne:(filter)=>chain(filter.posted_by.$in.includes(owner)?show:null),
        updateOne:async (filter, update, options)=>{writes.push({kind:'show',filter,update,options});return {modifiedCount:1}},
        db:{transaction:async f=>{transaction++;const snapshot=writes.slice();try{return await f({txn:true})}catch(e){writes=snapshot;throw e}}}};
    const Dealer={findOne:()=>chain(dealerExists?dealer:null),find:()=>chain(dealerExists?[dealer]:[]),
        updateOne:async(filter,update,options)=>{writes.push({kind:'dealer',filter,update,options});return {modifiedCount:mirrorFails?0:1}}};
    const Rsvp={create:async (docs,options)=>writes.push({kind:'activity',docs,options})};
    const moment=()=>({format:format=>({'dddd, MMMM Do, YYYY':'Saturday, January 10th, 2099','MMM':'Jan',D:'10',YYYY:'2099'})[format]});
    const exports={};
    const modules={'../models/show':Show,'../models/dealer':Dealer,'../models/rsvp':Rsvp,'./dealerController':{},'../util/helperFunctions':{},moment};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../controllers/adminController.js'),'utf8'),
        {exports,require:key=>modules[key]||require(key),process:{env:{}},console,Date,Intl});
    const req={oidc:{user:{email:'clubmekon@gmail.com'}},session:{manualPaymentToken:'token'},params:{id},
        body:{id,dealer_id:selected?dealerId:'',csrf:'token',name:'Typed Name',email:selected?'tampered@example.test':email,
            number_of_tables:String(count),table_rent:'0',notes:'test'}, query:{q:'Actual Dealer'}, flash:(k,v)=>flashes.push([k,v])};
    const res={sendStatus:n=>{status=n},redirect:p=>{redirect=p},set(){},json:v=>{json=v}};
    return {req,res,exports,get state(){return {writes,flashes,transaction,status,redirect,json}}};
}
test('existing dealer selection uses database identity and rent, atomically writes roster and portal and removes that dealer from waitlist',async()=>{
    const h=harness();await h.exports.add_dealer_rsvp(h.req,h.res,e=>{throw e});
    const {writes,redirect,flashes}=h.state;assert.equal(writes.length,3);
    const row=writes[0].update.$push.dealer_rsvp_list;
    assert.equal(row.name,'Actual Dealer');assert.equal(row.email,email);assert.equal(row.rent_due,160);assert.equal(row.paid,false);
    assert.equal(writes[0].update.$inc.number_of_tables_for_rent,-2);
    assert.ok(writes[0].update.$pull.waiting_list.email.test(email));
    assert.equal(writes[1].update.$push.shows.id,id);assert.equal(writes[1].update.$push.shows.name,'Test Show');
    assert.equal(writes[1].update.$push.shows.number_of_tables,2);assert.equal(writes[1].update.$push.shows.rent_due,160);
    assert.equal(writes[1].update.$set.dealer_list_steve,true);assert.ok(writes.every(w=>w.options.session.txn));
    assert.equal(redirect,'/admin/rsvp-list/'+id);assert.match(flashes[0][1],/My RSVPs/);
});
test('wrong CSRF, duplicate, over-capacity and other organizer cannot change reservations',async()=>{
    for(const h of [harness({count:5}),harness({duplicate:true}),harness({owner:'john bastone'}),harness({available:1}),harness({dealerExists:false})]){
        await h.exports.add_dealer_rsvp(h.req,h.res,e=>{throw e});assert.equal(h.state.writes.length,0);
    }
    const h=harness();h.req.body.csrf='wrong';await h.exports.add_dealer_rsvp(h.req,h.res,e=>{throw e});
    assert.equal(h.state.status,403);assert.equal(h.state.transaction,0);
});
test('failed account mirror rolls back show and activity writes',async()=>{
    const h=harness({mirrorFails:true});let failure;await h.exports.add_dealer_rsvp(h.req,h.res,e=>{failure=e});
    assert.match(failure.message,/dealer copy changed/);assert.equal(h.state.writes.length,0);
});
test('typed email of existing dealer attaches to account; unregistered dealer remains roster-only',async()=>{
    const existing=harness({selected:false});await existing.exports.add_dealer_rsvp(existing.req,existing.res,e=>{throw e});assert.equal(existing.state.writes[1].kind,'dealer');
    const guest=harness({selected:false,dealerExists:false});await guest.exports.add_dealer_rsvp(guest.req,guest.res,e=>{throw e});assert.equal(guest.state.writes.length,2);assert.equal(guest.state.writes[0].update.$push.dealer_rsvp_list.name,'Typed Name');
});
test('dealer lookup returns only id, name, email; unauthorized organizer sees no matches',async()=>{
    const h=harness();await h.exports.searchReservationDealers(h.req,h.res,e=>{throw e});
    assert.equal(h.state.json.length,1);assert.equal(h.state.json[0].email,email);assert.equal(h.state.json[0].id,dealerId);
    assert.equal(Object.keys(h.state.json[0]).sort().join(','),'email,id,name');
    const other=harness({owner:'john bastone'});await other.exports.searchReservationDealers(other.req,other.res,e=>{throw e});assert.equal(other.state.status,403);
});

