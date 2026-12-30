const mongoose = require('mongoose');

// Immutable confirmation records; the id is derived from the provider receipt.
// These are separate from reservations so cancellations cannot erase history.
const schema = new mongoose.Schema({
    name: String,
    email: String,
    show: String,
    date: String,
    posted_by: String,
    reservation: String,
    provider_id: String,
    method: String,
    rent_due: Number,
    paidAt: Date
});
schema.index({ posted_by: 1, paidAt: -1, _id: -1 });
module.exports = mongoose.model('PaymentEvent', schema);
