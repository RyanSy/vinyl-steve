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

test('activity includes verified Stripe and wallet payments, retains existing entries and scopes by organizer', async () => {
    let walletReads = 0;
    const when = new Date('2026-12-30T14:00:00Z');
    const stripeRows = [
        { _id: '000000000000000000000001', name: 'Stripe Vendor', email, show: 'Buffalo Record Riot',
          date: '2027-01-02', paidAt: when, method: 'Stripe', rent_due: 100, posted_by: 'mayfieldmouse' },
        { _id: '000000000000000000000002', name: 'John Vendor', show: 'John show',
          date: '2027-01-03', paidAt: when, method: 'Stripe', rent_due: 80, posted_by: 'john bastone' }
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
    assert.equal(paid.length, 2);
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
