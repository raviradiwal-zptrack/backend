// A doctor's Rx status. RX = prescribing our products now; NON_RX = not prescribing;
// POTENTIAL = not prescribing yet, but may start after follow-up visits. (VARCHAR column, no database change needed.)
const RX_STATUSES = ['RX', 'NON_RX', 'POTENTIAL'];
const isRxStatus = (v) => RX_STATUSES.includes(v);
const RX_ERROR = 'rx_status must be RX, NON_RX or POTENTIAL';
module.exports = { RX_STATUSES, isRxStatus, RX_ERROR };
