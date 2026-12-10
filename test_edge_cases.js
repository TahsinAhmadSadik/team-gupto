'use strict';

const assert = require('assert');
const { handleEvent } = require('./sessionStore');

const TS = (m) => `2026-12-10T22:${String(m).padStart(2, '0')}:00+06:00`;
const cust = {
  id: 'C-1', segment: 'ELDERLY', age_band: '60+',
  account_age_days: 500, last_active_days: 2, avg_monthly_out: 10000, home_geo: 'Dhaka',
};

async function run() {
  // 1. Validation 400 errors before SESSION_START & without consuming seq turns
  let r = await handleEvent({ session_id: 'S-EDGE', seq: 2, type: 'SIM_SWAP', ts: TS(0), received_at: TS(0), customer: cust });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error, 'UNKNOWN_SESSION');

  // 2. SESSION_START with hold_capacity_per_hour = 1, gap_timeout_ms = 150
  r = await handleEvent({
    session_id: 'S-EDGE', seq: 1, type: 'SESSION_START', ts: TS(0), received_at: TS(0),
    config: {
      night_start: TS(0), night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 1, gap_timeout_ms: 150,
      accounts: [
        { account_id: 'A-1', customer_id: 'C-1', balance: 50000 },
        { account_id: 'A-2', customer_id: 'C-2', balance: 10000 },
      ],
      rules: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-TYPE-STRICT', priority: 5, enabled: true,
            text: 'If whether the payee is new equals the number 1, then decline it as card testing, and don\'t check any further rules.',
          },
          {
            id: 'R-CONFIRMED', priority: 10, enabled: true,
            text: 'If the bank\'s analysts have confirmed this payee as a fraudster, then decline it as mule activity, freeze the account, and don\'t check any further rules.',
          },
          {
            id: 'R-HOLD-ELDERLY', priority: 20, enabled: true,
            text: 'If the customer is elderly customers and the amount is more than 5000 Taka, then hold it for the analysts as a social engineering scam, and keep checking the rest.',
          },
        ],
      },
    },
  });
  assert.strictEqual(r.status, 200);

  // 3. Invalid 400 request on seq=2 must NOT consume seq=2
  r = await handleEvent({ session_id: 'S-EDGE', seq: 2, type: 'TRANSFER', ts: TS(1), received_at: TS(1) });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error, 'MISSING_FIELD');

  // 4. Valid seq=2 INTERNAL transfer -> triggers R-HOLD-ELDERLY (capacity 1/1 used), NOT R-TYPE-STRICT (true !== 1)
  const seq2Payload = {
    session_id: 'S-EDGE', seq: 2, type: 'TRANSFER', ts: TS(2), received_at: TS(2),
    customer: cust, account_id: 'A-1', amount: 10000, rail: 'INTERNAL',
    device_id: 'D-1', geo: 'Dhaka',
    counterparty: { account_id: 'A-2', bank: 'Byte City Bank', name: 'Receiver', first_seen: null },
  };
  r = await handleEvent(seq2Payload);
  assert.strictEqual(r.body.decision, 'HOLD');
  assert.deepStrictEqual(r.body.matched_rules, ['R-HOLD-ELDERLY']);
  assert.strictEqual(r.body.balance_after, 40000);

  // 5. Idempotency (exact replay) & 409 PAYLOAD_MISMATCH
  r = await handleEvent(seq2Payload);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.decision, 'HOLD');

  r = await handleEvent({ ...seq2Payload, amount: 12000 });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error, 'PAYLOAD_MISMATCH');

  // 6. Drop seq=3 by sending seq=4 and waiting > 150ms gap timeout; seq=4 exceeds hold capacity -> APPROVE
  r = await handleEvent({
    session_id: 'S-EDGE', seq: 4, type: 'BILL_PAY', ts: TS(4), received_at: TS(4),
    customer: cust, account_id: 'A-1', amount: 6000, biller_category: 'ELECTRICITY',
  });
  assert.strictEqual(r.body.decision, 'APPROVE');
  assert.deepStrictEqual(r.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  assert.deepStrictEqual(r.body.matched_rules, ['R-HOLD-ELDERLY']);
  assert.strictEqual(r.body.balance_after, 34000);

  // 7. Late arrival of dropped seq=3 -> 409 STALE_SEQ
  r = await handleEvent({ session_id: 'S-EDGE', seq: 3, type: 'SIM_SWAP', ts: TS(3), received_at: TS(3), customer: cust });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error, 'STALE_SEQ');

  // 8. ANALYST_VERDICT FRAUD on seq=2 -> releases 10000 hold back to A-1 (34000 -> 44000) & marks A-2 confirmed_fraud
  r = await handleEvent({
    session_id: 'S-EDGE', seq: 5, type: 'ANALYST_VERDICT', ts: TS(5), received_at: TS(5),
    ref_seq: 2, verdict: 'FRAUD',
  });
  assert.strictEqual(r.status, 200);

  // 9. Transfer to A-2 -> hits R-CONFIRMED, freezes A-1, balance stays 44000
  r = await handleEvent({
    session_id: 'S-EDGE', seq: 6, type: 'TRANSFER', ts: TS(6), received_at: TS(6),
    customer: cust, account_id: 'A-1', amount: 2000, rail: 'INTERNAL',
    device_id: 'D-1', geo: 'Dhaka',
    counterparty: { account_id: 'A-2', bank: 'Byte City Bank', name: 'Receiver', first_seen: null },
  });
  assert.strictEqual(r.body.decision, 'DECLINE');
  assert.deepStrictEqual(r.body.reason_codes, ['MULE_ACTIVITY']);
  assert.deepStrictEqual(r.body.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
  assert.strictEqual(r.body.balance_after, 44000);

  // 10. Money-in into frozen account succeeds (44000 + 5000 = 49000), money-out is declined with ACCOUNT_FROZEN
  r = await handleEvent({
    session_id: 'S-EDGE', seq: 7, type: 'REMITTANCE_IN', ts: TS(7), received_at: TS(7),
    customer: cust, account_id: 'A-1', amount: 5000, source_country: 'UAE',
  });
  assert.strictEqual(r.body.decision, 'APPROVE');
  assert.strictEqual(r.body.balance_after, 49000);

  r = await handleEvent({
    session_id: 'S-EDGE', seq: 8, type: 'BILL_PAY', ts: TS(8), received_at: TS(8),
    customer: cust, account_id: 'A-1', amount: 1000, biller_category: 'GAS',
  });
  assert.strictEqual(r.body.decision, 'DECLINE');
  assert.deepStrictEqual(r.body.reason_codes, ['ACCOUNT_FROZEN']);
  assert.strictEqual(r.body.balance_after, 49000);

  console.log('All edge-case assertions passed!');
  process.exit(0);
}

run().catch((e) => {
  console.error('EDGE TEST FAILED:', e);
  process.exit(1);
});