// Check the provider-confirmed session against the actual reservation, not
// client-supplied rent or the fact that a browser reached the success page.
const rentalCharge = rent => Math.round(rent * 100 * 1.035);
function matches(session, booking) {
    const { email, showId, row } = booking;
    const meta = session?.metadata;
    return session?.mode === 'payment' && session.status === 'complete' &&
        session.payment_status === 'paid' && session.currency === 'usd' &&
        meta?.email === email && meta?.id === showId &&
        (meta.rsvp ? meta.rsvp === String(row._id) :
            Number.isFinite(session.created) && session.created >= row._id.getTimestamp().getTime() / 1000) &&
        session.amount_total === rentalCharge(row.rent_due);
}
module.exports = { rentalCharge, matches };
