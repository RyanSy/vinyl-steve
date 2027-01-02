const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function createDashboard() {
    const when = new Date('2026-12-30T14:00:00Z');
    const owners = ['john bastone'];
    const reserve = Array.from({length: 30}, (_, i) => ({
        _id: (i + 1).toString(16).padStart(24, '0'), createdAt: new Date(when.getTime() + i * 1000),
        name: 'Dealer ' + i, show: 'Test Show', date: '2027-01-02', posted_by: owners[0]
    }));
    function model(rows) {
        return { find: () => ({
            select() { return this; }, sort() { return this; }, limit() { return this; },
            maxTimeMS() { return this; }, lean: async () => rows
        }) };
    }
    const modules = {
        moment: {}, mongoose: { Types: { ObjectId: class {} } },
        '../models/dealer': { ...model([]), aggregate: () => ({ option: async () => [] }) },
        '../models/rsvp': model(reserve),
        '../models/cancellation': model([]),
        '../models/waitlistEvent': model([]),
        '../models/paymentEvent': model([])
    };
    const exports = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../controllers/dashboard.js'), 'utf8'), {
        exports, require: key => modules[key], process: { env: {} }, Date
    });
    return { dashboard: exports, owners };
}

test('mobile preview shows exactly 10 newest entries without changing desktop pagination', async () => {
    const { dashboard, owners } = createDashboard();
    const latest = await dashboard.activity(owners);
    assert.equal(latest.activity.length, 25);
    assert.equal(latest.mobileActivity.length, 10);
    assert.equal(latest.mobileAdditional.length, 15);
    assert.equal(latest.mobileActivity[0].dealer, 'Dealer 29');
    assert.equal(latest.mobileActivity[9].dealer, 'Dealer 20');
    assert.equal(latest.mobileAdditional[0].dealer, 'Dealer 19');
    assert.equal(latest.mobileActivity[0].kind, 'reservation');
    assert.match(latest.mobileActivity[0].token, /^\d{13}-[0-9a-f]{24}$/);
    assert.equal(latest.activity[0].kind, undefined);
    assert.ok(latest.older);
    const archive = await dashboard.activity(owners, latest.older);
    assert.equal(archive.browsing, true);
    assert.equal(archive.mobileActivity.length, archive.activity.length);
    assert.equal(archive.mobileAdditional.length, 0);
});

// Use the same auto-registration and full view engine as app.js. HBS normalizes
// hyphens in partial filenames to underscores; manual registration would hide that bug.
test('real HBS engine renders mobile and desktop activity using registered partials', async () => {
    const hbs = require('hbs');
    const app = require('express')();
    app.set('views', path.join(__dirname, '../views'));
    app.set('view engine', 'hbs');
    await new Promise((resolve, reject) => hbs.registerPartials(
        path.join(__dirname, '../views/partials'), err => err ? reject(err) : resolve()));
    assert.ok(hbs.handlebars.partials.mobile_activity_row);
    const { dashboard, owners } = createDashboard();
    const activity = await dashboard.activity(owners);
    const html = await new Promise((resolve, reject) => app.render('admin-dashboard', {
        ...activity, name: 'Test admin', isAdmin: true, shows: [], pastShows: [],
        mobileActivityScope: 'fixture'
    }, (err, rendered) => err ? reject(err) : resolve(rendered)));
    const panel = html.split('id="mobile-activity-panel"')[1].split('class="mobile-activity-more"')[0];
    assert.equal((panel.match(/data-activity-token=/g) || []).length, 10);
    assert.equal((html.split('id="activity"')[1].match(/<article>/g) || []).length, 25);
});
