// Run with node --test availability.test.js. No database or email connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const id = '0123456789abcdef01234567';
const date = '2099-05-02';
const stub = (path, exports) => {
    const filename = require.resolve(path);
    require.cache[filename] = { filename, loaded: true, exports };
};
const db = {};
const bookings = {};
stub('./models/show', db);
stub('./models/dealer', {});
stub('./controllers/dealerController', bookings);
const { setAvailability } = require('./controllers/adminController');

test('edit only the remaining inventory of an eligible show', async () => {
    let available = 0, emails = 0, writes = 0;
    const reserved = 40;
    db.findOneAndUpdate = (filter, change, options) => {
        assert.equal(filter._id, id);
        assert.equal(filter.rsvp, true);
        assert.equal(filter.date.$eq, date);
        assert.ok(filter.date.$gte);
        assert.equal(options.new, true);
        assert.deepEqual(change, { $set: { number_of_tables_for_rent: change.$set.number_of_tables_for_rent } });
        assert.deepEqual(filter.$expr.$eq[0], { $sum: '$dealer_rsvp_list.number_of_tables' });
        return { lean() {
            if (!filter.posted_by.$in.includes('mayfieldmouse') ||
                filter.number_of_tables_for_rent !== available ||
                filter.$expr.$eq[1] !== reserved) return null;
            available = change.$set.number_of_tables_for_rent;
            writes++;
            return { name: 'Test', waiting_list: [{}], number_of_tables_for_rent: available };
        }};
    };
    bookings.notifyOpening = async (show, count) => {
        assert.equal(count, 3);
        assert.equal(show.number_of_tables_for_rent, 3);
        emails++;
    };
    async function edit(body, email = 'clubmekon@gmail.com', header = 'dashboard') {
        const req = {
            oidc: { user: { email } }, params: { id }, flash() {},
            get: () => header, is: type => type === 'application/json',
            body: { previous: 0, reserved, available: 3, date, notify: false, ...body }
        };
        return setAvailability(req, { sendStatus: code => code, json: value => value }, err => { throw err; });
    }
    assert.equal(await edit({}, 'dealer@example.com'), 403);
    assert.equal(await edit({}, undefined, ''), 403);
    assert.equal(await edit({}, 'johnbastone@optonline.net'), 409);
    for (const value of [0, -1, null, 1.5, '2', Number.MAX_SAFE_INTEGER]) {
        assert.equal(await edit({ available: value }), 400);
    }
    assert.equal(await edit({ reserved: 39 }), 409);
    assert.equal(writes, 0);
    assert.deepEqual(await edit({ notify: true }), { available: 3 });
    assert.equal(await edit({ notify: true }), 409);
    assert.equal(await edit({ previous: 3, available: 0, notify: true }), 400);
    assert.deepEqual(await edit({ previous: 3, available: 0 }), { available: 0 });
    assert.deepEqual(await edit({ available: 1 }), { available: 1 });
    assert.equal(writes, 3);
    assert.equal(emails, 1);
});
