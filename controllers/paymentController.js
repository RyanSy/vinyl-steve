const Show = require('../models/show');
const Dealer = require('../models/dealer');
const PaymentEvent = require('../models/paymentEvent');
const { rentalCharge, matches } = require('../util/stripePayment');
const { createHash } = require('node:crypto');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const transporter = nodemailer.createTransport({
    host: process.env.BREVO_SMTP_SERVER,
    port: process.env.BREVO_SMTP_PORT,
    secure: false, // true for port 465, false for other ports
    auth: {
        user: process.env.BREVO_LOGIN,
        pass: process.env.BREVO_SMTP_KEY,
    },
});


// Resolve the authenticated dealer's current reservation and its mirror.
async function stripeBooking(email, showId) {
  ensure(typeof email === 'string' && email && typeof showId === 'string' && /^[a-f0-9]{24}$/.test(showId));
  const show = await Show.findById(showId).lean();
  const rows = show?.dealer_rsvp_list.filter(row => row.email === email) || [];
  ensure(rows.length === 1 && rows[0]._id && Number.isFinite(rows[0].rent_due) && rows[0].rent_due > 0);
  const dealer = await Dealer.findOne({ email }).lean();
  const mirrors = dealer?.shows.filter(row => row.id === showId) || [];
  ensure(mirrors.length === 1 && mirrors[0].rent_due === rows[0].rent_due && !!mirrors[0].paid === !!rows[0].paid);
  return { email, showId, show, row: rows[0], mirror: mirrors[0] };
}

// Create Stripe checkout using the current rent and an exact reservation ID.
exports.create_checkout_session = async (req, res) => {
  const name = req.session.name;
  const email = req.oidc.user.email;
  const id = req.body.id;
  try {
    const b = await stripeBooking(email, id);
    ensure(!b.row.paid);
    const session = await stripe.checkout.sessions.create({
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: `${b.show.name} - Table Rent (includes 3.5% convenience fee)`,
          },
          unit_amount: rentalCharge(b.row.rent_due),
        },
        quantity: 1,
      }],
      metadata: { email, id, rsvp: String(b.row._id) },
      mode: 'payment',
      success_url: `${process.env.AUTH0_BASE_URL}/payment-confirmation/${encodeURIComponent(email)}/${id}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.AUTH0_BASE_URL}/payment-unsuccessful`
    });
    res.redirect(303, session.url);
  } catch (err) {
    console.warn('Stripe checkout unavailable', err?.code);
    res.render('error', { userName: name, userEmail: email });
  }
};

// For a checkout created before this release, the old return URL does not
// contain the session id. Only accept a unique matching completed session
// in the recent checkout history, created after this reservation.
async function confirmedStripeSession(req, b) {
  if (typeof req.query.session_id === 'string' && req.query.session_id.startsWith('cs_')) {
    const session = await stripe.checkout.sessions.retrieve(req.query.session_id);
    ensure(matches(session, b));
    return session;
  }
  ensure(req.query.session_id === undefined);
  const created = Math.max(Math.floor(Date.now() / 1000) - 172800,
    b.row._id.getTimestamp().getTime() / 1000);
  let found;
  for await (const session of stripe.checkout.sessions.list({ created: { gte: created }, status: 'complete', limit: 100 })) {
    if (!matches(session, b)) continue;
    ensure(!found);
    found = session;
  }
  ensure(found);
  return found;
}

// Record the transition to PAID in the same transaction as both RSVP copies.
// A retry or a refreshed confirmation page cannot create another event.
exports.payment_conformation = async (req, res) => {
  const id = req.params.id;
  const email = req.oidc.user.email;
  try {
    ensure(email === req.params.email);
    const b = await stripeBooking(email, id);
    if (b.row.paid) return res.render('payment-confirmation');
    const receipt = await confirmedStripeSession(req, b);
    const eventId = new mongoose.Types.ObjectId(createHash('sha256').update('stripe:' + receipt.id).digest('hex').slice(0, 24));
    await PaymentEvent.init();
    const changed = await Show.db.transaction(async session => {
      const existing = await PaymentEvent.findById(eventId).session(session).lean();
      if (existing) {
        ensure(existing.reservation === String(b.row._id));
        return false;
      }
      const show = await Show.updateOne({
        _id: id, posted_by: b.show.posted_by,
        dealer_rsvp_list: { $elemMatch: { _id: b.row._id, email, rent_due: b.row.rent_due, paid: { $ne: true } } }
      }, { $set: { 'dealer_rsvp_list.$.paid': true } }, { session });
      ensure(show.modifiedCount === 1);
      const dealer = await Dealer.updateOne({
        email, shows: { $elemMatch: { _id: b.mirror._id, id, rent_due: b.row.rent_due, paid: { $ne: true } } }
      }, { $set: { 'shows.$.paid': true } }, { session });
      ensure(dealer.modifiedCount === 1);
      await PaymentEvent.create([{
        _id: eventId, reservation: String(b.row._id), provider_id: receipt.id,
        name: b.row.name, email, show: b.show.name, date: b.show.date,
        posted_by: b.show.posted_by, method: 'Stripe', rent_due: b.row.rent_due, paidAt: new Date()
      }], { session });
      return true;
    });
    if (changed) {
      const total = (receipt.amount_total / 100).toFixed(2);
      await transporter.sendMail({
        from: '"Vinyl Steve" <info@vinylsteve.com>', to: 'recordriots@gmail.com',
        subject: `Table rent payment from ${b.row.name} for ${b.show.name} on ${b.show.date}`,
        text: `${b.row.name} has paid $${total} (including the card fee) for ${b.show.name} on ${b.show.date}.`
      }).catch(() => console.warn('Stripe payment notification failed', id));
    }
    return res.render('payment-confirmation');
  } catch (err) {
    console.warn('Stripe payment confirmation pending', id, err?.code);
    return res.status(409).send('Payment could not be confirmed. Please do not pay again. Check My RSVPs or contact Record Riots for help.');
  }
};

// PayPal Checkout (including eligible US Venmo buyers). Only the public ID goes to the view.
const { PAYPAL_CLIENT_ID: clientId, PAYPAL_CLIENT_SECRET: secret, PAYPAL_WEBHOOK_ID: hook } = process.env;
const live = 'https://api-m.paypal.com';
const merchant = 'irisorders@yahoo.com';
const orders = () => Show.db.collection('paypal_orders');
const claims = () => Show.db.collection('paypal_captures');
let token, expires = 0, readyUntil = 0;
function ensure(ok) { if (!ok) throw new Error('Checkout validation failed'); }
async function paypal(path, body, requestId) {
  ensure(clientId && secret && hook);
  if (Date.now() >= expires) {
    const auth = await fetch(live + '/v1/oauth2/token', {
      method: 'POST', signal: AbortSignal.timeout(6000),
      headers: { Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials'
    });
    ensure(auth.ok);
    const data = await auth.json();
    ensure(data.access_token);
    token = data.access_token;
    expires = Date.now() + (data.expires_in - 90) * 1000;
  }
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  if (requestId) headers['PayPal-Request-Id'] = requestId;
  const response = await fetch(live + path, { headers, signal: AbortSignal.timeout(9000),
    method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
  if (response.status === 401) expires = 0;
  ensure(response.ok);
  return response.json();
}

exports.paypalOptions = async (req, res, next) => {
  if (clientId && secret && hook) {
    try {
      if (Date.now() >= readyUntil) {
        const subscription = await paypal('/v1/notifications/webhooks/' + hook);
        ensure(subscription.url === 'https://www.vinylsteve.com/paypal/webhook' &&
          subscription.event_types.some(e => e.name === 'PAYMENT.CAPTURE.COMPLETED'));
        readyUntil = Date.now() + 600000;
      }
      res.locals.paypalClientId = clientId;
    } catch { console.warn('PayPal connection check failed'); }
  }
  next();
};

function dealerEmail(req) {
  const email = req.oidc.user.email;
  ensure(email && req.is('application/json') && req.get('X-VinylSteve') === 'checkout');
  return email;
}
async function booking(email, showId, rsvp) {
  ensure([showId, rsvp].every(id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)));
  const show = await Show.findById(showId).lean();
  ensure(show?.posted_by === 'mayfieldmouse' && !show.isInternational);
  const row = show.dealer_rsvp_list.find(r => String(r._id) === rsvp && r.email === email);
  ensure(row && !row.paid && Number.isFinite(row.rent_due) && row.rent_due > 0);
  const dealer = await Dealer.findOne({email}).lean();
  const mirrors = dealer.shows.filter(s => s.id === showId);
  ensure(mirrors.length === 1 && !mirrors[0].paid && mirrors[0].rent_due === row.rent_due);
  return {email, showId, rsvp, mirror: String(mirrors[0]._id), rent: row.rent_due,
    value: row.rent_due.toFixed(2), title: show.name + ' ' + show.date, name: row.name};
}
const orderPath = '/v2/checkout/orders/';
exports.paypalCreate = async (req, res) => {
  try {
    const b = await booking(dealerEmail(req), req.body.show, req.body.rsvp);
    ensure(!await claims().findOne({_id:b.rsvp}));
    const key = require('node:crypto').randomUUID();
    const order = await paypal('/v2/checkout/orders', {intent:'CAPTURE',
      application_context:{shipping_preference:'NO_SHIPPING'},
      purchase_units:[{custom_id:key, description:('Table rent - ' + b.title).slice(0,125),
        payee:{email_address:merchant}, amount:{currency_code:'USD', value:b.value}}]}, key);
    ensure(order.id);
    await orders().insertOne({...b, _id:order.id, key, createdAt:new Date()});
    res.json({id:order.id});
  } catch { res.sendStatus(409); }
};

function verifyOrder(b, order) {
  ensure(order.id === b._id && order.intent === 'CAPTURE' && order.purchase_units.length === 1);
  const unit = order.purchase_units[0];
  ensure(unit.custom_id === b.key && unit.payee.email_address?.toLowerCase() === merchant &&
    unit.amount.currency_code === 'USD' && unit.amount.value === b.value);
  return unit;
}

// Approval alone is insufficient. Re-read the order even on signed webhook delivery.
async function reconcile(b, captureId) {
  const order = await paypal(orderPath + b._id);
  const unit = verifyOrder(b, order);
  const captures = unit.payments?.captures;
  ensure(order.status === 'COMPLETED' && captures?.length === 1);
  const c = captures[0];
  ensure(c.id && (!captureId || c.id === captureId) && c.status === 'COMPLETED' &&
    c.amount.currency_code === 'USD' && c.amount.value === b.value);
  const method = order.payment_source?.venmo ? 'Venmo' : 'PayPal';
  const {email, showId, rsvp, rent} = b;
  // One transaction for both RSVP copies and the receipt, including concurrent callbacks.
  const changed = await Show.db.transaction(async session => {
    const receipt = await orders().updateOne({_id:b._id, capture:{$exists:false}},
      {$set:{capture:c.id, method, paidAt:new Date()}}, {session});
    if (!receipt.modifiedCount) return false;
    const show = await Show.updateOne({_id:showId, posted_by:'mayfieldmouse',
      dealer_rsvp_list:{$elemMatch:{_id:rsvp,email,rent_due:rent,paid:{$ne:true}}}},
      {$set:{'dealer_rsvp_list.$.paid':true}}, {session});
    ensure(show.modifiedCount === 1);
    const dealer = await Dealer.updateOne({email,shows:{$elemMatch:{_id:b.mirror,id:showId,
      rent_due:rent,paid:{$ne:true}}}}, {$set:{'shows.$.paid':true}}, {session});
    ensure(dealer.modifiedCount === 1);
    return true;
  });
  if (changed) {
    await transporter.sendMail({from:'"Vinyl Steve" <info@vinylsteve.com>',to:'recordriots@gmail.com',
      subject:'Table rent paid via ' + method,
      text:b.name + ' (' + email + ') paid $' + b.value + ' for ' + b.title + '. Receipt: ' + c.id
    }).catch(() => console.warn('Payment notification failed', b._id));
  }
}
exports.paypalCapture = async (req, res) => {
  try {
    const email = dealerEmail(req);
    ensure(typeof req.body.id === 'string');
    const b = await orders().findOne({_id:req.body.id,email});
    ensure(b);
    if (b.capture) return res.json({paid:true});
    const path = orderPath + b._id;
    const order = await paypal(path);
    verifyOrder(b, order);
    if (order.status === 'APPROVED') {
      const current = await booking(email,b.showId,b.rsvp);
      ensure(current.mirror === b.mirror && current.rent === b.rent);
      // Competing checkouts cannot capture the same RSVP. Retry only this order after timeouts.
      await claims().updateOne({_id:b.rsvp,order:b._id},{$setOnInsert:{createdAt:new Date()}},{upsert:true});
      const result = await paypal(path + '/capture', {}, 'capture-' + b._id);
      if (['DECLINED','FAILED'].includes(result.purchase_units?.[0]?.payments?.captures?.[0]?.status)) {
        await claims().deleteOne({_id:b.rsvp,order:b._id});
        return res.sendStatus(409);
      }
    }
    await reconcile(b);
    res.json({paid:true});
  } catch { res.sendStatus(409); }
};
exports.paypalWebhook = async (req,res) => {
  const event = req.body;
  const id = event?.resource?.supplementary_data?.related_ids?.order_id;
  if (event?.event_type !== 'PAYMENT.CAPTURE.COMPLETED' || typeof id !== 'string' ||
      typeof event.resource.id !== 'string' || !req.get('paypal-transmission-sig')) return res.sendStatus(400);
  try {
    const b = await orders().findOne({_id:id});
    if (!b || b.capture) return res.sendStatus(204);
    const check = await paypal('/v1/notifications/verify-webhook-signature', {
      auth_algo:req.get('paypal-auth-algo'), cert_url:req.get('paypal-cert-url'),
      transmission_id:req.get('paypal-transmission-id'), transmission_sig:req.get('paypal-transmission-sig'),
      transmission_time:req.get('paypal-transmission-time'), webhook_id:hook, webhook_event:event
    });
    if (check.verification_status !== 'SUCCESS') return res.sendStatus(403);
    await reconcile(b,event.resource.id);
    res.sendStatus(204);
  } catch { console.warn('PayPal reconciliation pending',id); res.sendStatus(503); }
};

