const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { rentalCharge, matches } = require('../util/stripePayment');
const email = 'vendor@example.test';
const showId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const id = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const timestamp = new Date('2026-12-29T17:00:00Z');
function fakeId(value) {
    return { toString: () => value, getTimestamp: () => timestamp };
}
function readController(file, modules) {
    const exports = {};
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    vm.runInNewContext(source, { exports, require: key => key in modules ? modules[key] : require(key),
        console: { warn() {}, log() {} }, Date, process: { env: {} } }, { filename: file });
    return exports;
}
const booked = { email, showId, row: { _id: fakeId(id), rent_due: 100 } };
const receipt = { id: 'cs_test_receipt', mode: 'payment', status: 'complete', payment_status: 'paid',
    currency: 'usd', metadata: { email, id: showId, rsvp: id }, amount_total: 10350 };
test('Stripe confirmation must be paid, match the booking, currency and server-calculated rent', () => {
    assert.equal(rentalCharge(100), 10350);
    assert.ok(matches(receipt, booked));
    assert.ok(!matches({ ...receipt, payment_status: 'unpaid' }, booked));
    assert.ok(!matches({ ...receipt, amount_total: 100 }, booked));
    assert.ok(!matches({ ...receipt, currency: 'cad' }, booked));
    assert.ok(!matches({ ...receipt, metadata: { ...receipt.metadata, rsvp: 'different' } }, booked));
    assert.ok(!matches({ ...receipt, metadata: { ...receipt.metadata, email: 'stranger@example.test' } }, booked));
    assert.ok(matches({ ...receipt, metadata: { email, id: showId }, created: timestamp.getTime() / 1000 }, booked));
    assert.ok(!matches({ ...receipt, metadata: { email, id: showId }, created: timestamp.getTime() / 1000 - 1 }, booked));
});

test('paid Stripe confirmation updates both records and creates just one scoped payment event', async () => {
    const row = { ...booked.row, email, name: 'Test Vendor', paid: false };
    const mirror = { id: showId, _id: fakeId('cccccccccccccccccccccccc'), rent_due: 100, paid: false };
    const events = [];
    let notices = 0;
    let checkout;
    let verified = receipt;
    const show = { posted_by: 'mayfieldmouse', name: 'Buffalo Record Riot', date: '2027-01-02', dealer_rsvp_list: [row] };
    const controller = readController('controllers/paymentController.js', {
        '../models/show': {
            findById: () => ({ lean: async () => show }),
            updateOne: async () => { row.paid = true; return { modifiedCount: 1 }; },
            db: { transaction: async f => f({}) }
        },
        '../models/dealer': {
            findOne: () => ({ lean: async () => ({ shows: [mirror] }) }),
            updateOne: async () => { mirror.paid = true; return { modifiedCount: 1 }; }
        },
        '../models/paymentEvent': {
            init: async () => {},
            findById: () => ({ session: () => ({ lean: async () => events[0] }) }),
            create: async (items) => events.push(...items)
        },
        '../util/stripePayment': { rentalCharge, matches },
        mongoose: { Types: { ObjectId: class { constructor(value) { this.value = value; } } } },
        stripe: () => ({ checkout: { sessions: {
            create: async body => { checkout = body; return { url: 'https://checkout.example.test' }; },
            retrieve: async () => verified
        } } }),
        nodemailer: { createTransport: () => ({ sendMail: async () => { notices++; } }) }
    });
    const makeRes = () => ({
        code: 200, status(code) { this.code = code; return this; },
        render(value) { this.rendered = value; return this; },
        redirect(code, url) { this.code = code; this.url = url; return this; },
        send(message) { this.message = message; return this; }
    });
    const req = { oidc: { user: { email } }, session: { name: 'Test Vendor' },
        body: { id: showId, rent_due: 1, name: 'Tampered name' },
        params: { id: showId, email }, query: { session_id: receipt.id } };
    let res = makeRes();
    await controller.create_checkout_session(req, res);
    assert.equal(res.code, 303);
    assert.equal(checkout.line_items[0].price_data.unit_amount, 10350);
    assert.equal(checkout.metadata.rsvp, id);
    assert.match(checkout.success_url, /session_id=\{CHECKOUT_SESSION_ID\}/);
    // Reaching the return page without an actual provider confirmation is not payment.
    verified = { ...receipt, payment_status: 'unpaid' };
    res = makeRes();
    await controller.payment_conformation(req, res);
    assert.equal(res.code, 409);
    assert.equal(row.paid, false);
    assert.equal(events.length, 0);
    verified = receipt;
    res = makeRes();
    await controller.payment_conformation(req, res);
    assert.equal(res.rendered, 'payment-confirmation');
    assert.equal(row.paid, true);
    assert.equal(mirror.paid, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].posted_by, 'mayfieldmouse');
    assert.equal(events[0].method, 'Stripe');
    assert.equal(events[0].rent_due, 100);
    assert.equal(notices, 1);
    await controller.payment_conformation(req, makeRes());
    assert.equal(events.length, 1);
    assert.equal(notices, 1);
    res = makeRes();
    await controller.payment_conformation({ ...req, params: { ...req.params, email: 'other@example.test' } }, res);
    assert.equal(res.code, 409);
});

test('activity includes verified Stripe, wallet and manual payments, retains existing entries and scopes by organizer', async () => {
    let walletReads = 0;
    const when = new Date('2026-12-30T14:00:00Z');
    const stripeRows = [
        { _id: '000000000000000000000001', name: 'Stripe Vendor', email, show: 'Buffalo Record Riot',
          date: '2027-01-02', paidAt: when, method: 'Stripe', rent_due: 100, posted_by: 'mayfieldmouse' },
        { _id: '000000000000000000000002', name: 'John Vendor', show: 'John show',
          date: '2027-01-03', paidAt: when, method: 'Stripe', rent_due: 80, posted_by: 'john bastone' },
        { _id: '000000000000000000000005', name: 'Manual Vendor', show: 'Erie Record Riot',
          date: '2027-01-30', paidAt: when, method: 'Manual', rent_due: 100, posted_by: 'mayfieldmouse' }
    ];
    function model(rows) {
        return { find: filter => {
            const filtered = filter.posted_by ? rows.filter(row => filter.posted_by.$in.includes(row.posted_by)) : rows;
            return { select() { return this; }, sort() { return this; }, limit() { return this; },
                maxTimeMS() { return this; }, lean: async () => filtered };
        } };
    }
    const Dealer = { ...model([]), aggregate: () => ({ option: async () => [] }) };
    const dashboard = readController('controllers/dashboard.js', {
        moment: {}, mongoose: { Types: { ObjectId: class {} } }, '../models/dealer': Dealer,
        '../models/rsvp': model([{ _id: '000000000000000000000003', name: 'Reserved Dealer',
            show: 'Buffalo Record Riot', date: '2027-01-02', createdAt: when, posted_by: 'mayfieldmouse' }]),
        '../models/cancellation': model([]), '../models/waitlistEvent': model([]),
        '../models/paymentEvent': model(stripeRows),
        '../models/show': { db: { collection: () => ({ find(filter) {
            walletReads++;
            assert.equal(filter.paidAt.$type, 'date');
            assert.equal(filter.capture.$type, 'string');
            assert.equal(filter.capture.$ne, '');
            return { sort() { return this; }, limit() { return this; }, toArray: async () => [{
                name: 'Wallet Vendor', email: 'wallet@example.test', title: 'Rochester Record Riot 2027-01-03',
                paidAt: when, rsvp: '000000000000000000000004', rent: 80, method: 'Venmo'
            }] };
        } }) } }
    });
    const steve = await dashboard.activity(['mayfieldmouse', 'ryan sy']);
    const paid = steve.activity.filter(r => r.label === 'PAID');
    assert.equal(paid.length, 3);
    assert.ok(paid.some(r => r.dealer === 'Manual Vendor' && r.paymentDetail.includes('100') && r.paymentDetail.endsWith('Manual')));
    assert.ok(paid.some(r => r.dealer === 'Stripe Vendor' && r.paymentDetail.includes('Stripe')));
    assert.ok(paid.some(r => r.dealer === 'Wallet Vendor' && r.show === 'Rochester Record Riot' && r.date === '2027-01-03' && r.paymentDetail.includes('Venmo')));
    assert.ok(steve.activity.some(r => r.label === 'Reservation'));
    assert.ok(!steve.activity.some(r => r.dealer === 'John Vendor'));
    assert.ok(!steve.activity.some(r => r.dealerEmail));
    const john = await dashboard.activity(['john bastone']);
    assert.equal(john.activity.length, 1);
    assert.equal(john.activity[0].dealer, 'John Vendor');
    assert.equal(walletReads, 1);
});


test('manual payment is authorized, atomic, deduplicated and does not alter reservations or waiting lists', async () => {
    const row = { _id: id, name: 'Test Vendor', email, rent_due: 100, number_of_tables: 2, paid: false };
    const mirror = { _id: 'cccccccccccccccccccccccc', id: showId, rent_due: 100, number_of_tables: 2, paid: false };
    const dealer = { _id: 'dddddddddddddddddddddddd', shows: [mirror] };
    const show = { name: 'Erie Record Riot', date: '2027-01-30', posted_by: 'mayfieldmouse',
        dealer_rsvp_list: [row], number_of_tables_for_rent: 5, waiting_list: [{name: 'Test waitlist'}] };
    const events = [];
    let writes = 0, failEvent = false, hasDealer = true;
    const session = {};
    const query = value => ({ session: actual => {
        assert.equal(actual, session);
        return { lean: async () => value };
    } });
    const controller = readController('controllers/adminController.js', {
        '../models/show': {
            findOne: filter => query(filter._id === showId && filter.posted_by.$in.includes(show.posted_by) ? show : null),
            db: { transaction: async fn => {
                const oldRow = row.paid, oldMirror = mirror.paid, size = events.length;
                try { return await fn(session); }
                catch (err) { row.paid = oldRow; mirror.paid = oldMirror; events.length = size; throw err; }
            } },
            updateOne: async (filter, update, opts) => {
                assert.equal(opts.session, session);
                assert.equal(filter._id, showId);
                assert.ok(filter.posted_by.$in.includes(show.posted_by));
                assert.equal(filter.dealer_rsvp_list.$elemMatch._id, id);
                assert.equal(filter.dealer_rsvp_list.$elemMatch.paid.$ne, true);
                assert.deepEqual(Object.keys(update), ['$set']);
                assert.deepEqual(Object.keys(update.$set), ['dealer_rsvp_list.$.paid']);
                assert.equal(update.$set['dealer_rsvp_list.$.paid'], true);
                writes++; row.paid = true; return { modifiedCount: 1 };
            }
        },
        '../models/dealer': {
            findOne: filter => query(filter.email === email && hasDealer ? dealer : null),
            updateOne: async (filter, update, opts) => {
                assert.equal(opts.session, session);
                assert.equal(filter._id, dealer._id);
                assert.equal(filter.shows.$elemMatch._id, mirror._id);
                assert.equal(filter.shows.$elemMatch.id, showId);
                assert.equal(filter.shows.$elemMatch.paid.$ne, true);
                assert.deepEqual(Object.keys(update), ['$set']);
                assert.deepEqual(Object.keys(update.$set), ['shows.$.paid']);
                assert.equal(update.$set['shows.$.paid'], true);
                mirror.paid = true; return { modifiedCount: 1 };
            }
        },
        '../models/paymentEvent': {
            init: async () => {},
            create: async (items, opts) => {
                assert.equal(opts.session, session);
                if (failEvent) throw new Error('test transaction rollback');
                events.push(...items);
            }
        },
        './dealerController': {}, moment: {}, '../util/helperFunctions': {}
    });
    const request = async (overrides = {}, actor = 'clubmekon@gmail.com') => {
        const req = { oidc: { user: { email: actor } }, session: {manualPaymentToken:'test-csrf'},
            body: { id: showId, rsvp_id: id, csrf:'test-csrf', expected_rent: '100',
                expected_tables:'2', ...overrides }, flash() {} };
        const res = { sendStatus: code => code, status: code => ({ send: () => code }), redirect: url => url };
        return controller.markPaid(req, res, err => { throw err; });
    };
    assert.equal(await request({}, email), 403);
    assert.equal(await request({}, 'johnbastone@optonline.net'), 403);
    assert.equal(await request({csrf:'bad'}), 403);
    assert.equal(await request({expected_rent:'80'}), 409);
    assert.equal(await request({expected_tables:'1'}), 409);
    assert.equal(writes, 0);
    failEvent = true;
    await assert.rejects(request(), /test transaction rollback/);
    assert.equal(row.paid, false);
    assert.equal(mirror.paid, false);
    assert.equal(events.length, 0);
    failEvent = false;
    assert.equal(await request(), '/admin/rsvp-list/' + showId);
    assert.equal(row.paid, true);
    assert.equal(mirror.paid, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].method, 'Manual');
    assert.equal(events[0].posted_by, show.posted_by);
    assert.equal(events[0].rent_due, 100);
    assert.equal(events[0].reservation, id);
    assert.ok(events[0].paidAt instanceof Date);
    assert.equal(await request(), '/admin/rsvp-list/' + showId);
    assert.equal(events.length, 1);
    // A previously paid mirror cannot create a second payment event.
    row.paid = false;
    assert.equal(await request(), 409);
    assert.equal(events.length, 1);
    // Admin-added reservations can also be paid without a portal account.
    hasDealer = false;
    assert.equal(await request(), '/admin/rsvp-list/' + showId);
    assert.equal(row.paid, true);
    assert.equal(events.length, 2);
    assert.equal(show.number_of_tables_for_rent, 5);
    assert.equal(show.waiting_list.length, 1);
    assert.equal(row.number_of_tables, 2);
});
