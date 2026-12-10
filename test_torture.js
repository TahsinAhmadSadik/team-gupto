'use strict';

const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const { handleEvent } = require('./sessionStore');
const { parseRuleText } = require('./ruleCompiler');
const night0 = require('./Night_Watch_Night_0.json');

const CUST = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 365,
  last_active_days: 10,
  avg_monthly_out: 20000,
  home_geo: 'Dhaka',
};

const CUST2 = {
  id: 'C-2',
  segment: 'BUSINESS',
  age_band: '60+',
  account_age_days: 100,
  last_active_days: 0,
  avg_monthly_out: 0,
  home_geo: 'Rajshahi',
};

function makeTs(minOffset, base = '2026-12-10T22:00:00+06:00') {
  const ms = Date.parse(base) + minOffset * 60000;
  return new Date(ms + 6 * 3600000).toISOString().slice(0, 19) + '+06:00';
}

function baseStart(session_id, rules, opts = {}) {
  return {
    session_id,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:00:00+06:00',
    received_at: '2026-12-10T22:00:00+06:00',
    config: {
      night_start: '2026-12-10T22:00:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: opts.holdCapacity ?? 5,
      gap_timeout_ms: opts.gapTimeoutMs ?? 1500,
      accounts: opts.accounts ?? [
        { account_id: 'A-1', customer_id: 'C-1', balance: 100000 },
        { account_id: 'A-2', customer_id: 'C-2', balance: 50000 },
      ],
      rules: {
        version: 'R-1',
        default: opts.default ?? { decision: 'APPROVE', reason: 'NONE' },
        rules,
      },
    },
  };
}

function mkTransfer(session_id, seq, minOff, opts = {}) {
  return {
    session_id,
    seq,
    type: 'TRANSFER',
    ts: opts.ts || makeTs(minOff),
    received_at: opts.ts || makeTs(minOff),
    customer: opts.customer || CUST,
    account_id: opts.account_id || 'A-1',
    amount: opts.amount ?? 1000,
    rail: opts.rail || 'NPSB',
    device_id: opts.device_id || 'D-1',
    geo: opts.geo || 'Dhaka',
    counterparty: {
      account_id: opts.cp_id || 'X-1',
      bank: 'City Bank',
      name: 'Payee',
      first_seen: opts.first_seen !== undefined ? opts.first_seen : null,
    },
    ...(opts.memo !== undefined ? { memo: opts.memo } : {}),
  };
}

async function testNight0() {
  // Respect actual wave order: seq 1, seq 2, then [seq 4, seq 3] OOO, then seq 5, 6, 7
  const bySeq = new Map(night0.deliveries.map((d) => [d.event.seq, d]));
  assert.deepStrictEqual((await handleEvent(bySeq.get(1).event)).body, bySeq.get(1).body);
  assert.deepStrictEqual((await handleEvent(bySeq.get(2).event)).body, bySeq.get(2).body);

  const p4 = handleEvent(bySeq.get(4).event);
  await new Promise((r) => setTimeout(r, 20));
  const p3 = handleEvent(bySeq.get(3).event);
  const [r4, r3] = await Promise.all([p4, p3]);
  assert.deepStrictEqual(r4.body, bySeq.get(4).body);
  assert.deepStrictEqual(r3.body, bySeq.get(3).body);

  for (const seq of [5, 6, 7]) {
    const d = bySeq.get(seq);
    const r = await handleEvent(d.event);
    assert.strictEqual(r.status, d.status);
    for (const [k, v] of Object.entries(d.body)) {
      if (k === 'explanation') continue;
      assert.deepStrictEqual(r.body[k], v, `Night0 seq ${seq} ${k}`);
    }
  }
}

async function testRuleCompilerEdgeCases() {
  const rSumEx = parseRuleText(
    'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one (both ends of the window included), not counting this event, is 50000 or more, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.strictEqual(rSumEx.when.fact, 'f.out_sum_30m');

  const rSumInc = parseRuleText(
    'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one (both ends of the window included), also counting this event, is 50000 or more, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.strictEqual(rSumInc.when.fact, 'f.out_sum_30m_inc');

  const rPayers = parseRuleText(
    'If the number of different account IDs among earlier transfers to the same payee account in the 60 minutes before this event (both ends of the window included) is 3 or more, then hold it for the analysts as a mule activity and keep checking the rest.'
  );
  assert.strictEqual(rPayers.when.fact, 'f.payers_60m');
  assert.strictEqual(rPayers.then.reason, 'MULE_ACTIVITY');

  const rSendersInc = parseRuleText(
    'If the number of different account IDs among earlier transfers to the same payee account in the 60 minutes before this event (both ends of the window included), and the current event also counts if it qualifies, is 3 or more, then hold it for the analysts as mule activity and keep checking the rest.'
  );
  assert.strictEqual(rSendersInc.when.fact, 'f.senders_to_cp_60m');

  const rEmptyAll = parseRuleText(
    'If all of an empty list of conditions are met, which is always true, then approve it with no fraud reason and keep checking the rest.'
  );
  assert.deepStrictEqual(rEmptyAll.when, { all: [] });

  const rNotEmptyAny = parseRuleText(
    'If it is not the case that any of an empty list of conditions is met, which is never true, then approve it with no fraud reason and keep checking the rest.'
  );
  assert.deepStrictEqual(rNotEmptyAny.when, { not: { any: [] } });

  const rEmptyIn = parseRuleText(
    'If the event\'s rail is one of an empty list of values, which is never true, then decline it as card testing and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rEmptyIn.when, { fact: 'event.rail', op: 'in', value: [] });

  const rEmptyNotIn = parseRuleText(
    'If the event\'s rail is none of an empty list of values, which is always true, then hold it for the analysts as a card testing and keep checking the rest.'
  );
  assert.deepStrictEqual(rEmptyNotIn.when, { fact: 'event.rail', op: 'not_in', value: [] });
  assert.strictEqual(rEmptyNotIn.then.reason, 'CARD_TESTING');

  const rBothAny = parseRuleText(
    'If both the customer\'s SIM was swapped 60 minutes ago or less and any one of these: the amount is 50000 or more, the payee is new, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.strictEqual(rBothAny.when.all.length, 2);
  assert.strictEqual(rBothAny.when.all[1].any.length, 2);

  const rEitherMissing = parseRuleText(
    'If either the memo is missing or null or the amount is 50000 or more, then hold it for the analysts as social engineering scam and keep checking the rest.'
  );
  assert.deepStrictEqual(rEitherMissing.when, {
    any: [
      { fact: 'event.memo', op: 'is_missing', value: null },
      { fact: 'event.amount', op: 'gte', value: 50000 },
    ],
  });

  const rOutcomeFirstHold = parseRuleText(
    'Decline the transfer as an account takeover when three things hold: the amount is 50000 or more, the payee is new, and the rail is NPSB. Keep checking the rest.'
  );
  assert.strictEqual(rOutcomeFirstHold.then.decision, 'DECLINE');
  assert.strictEqual(rOutcomeFirstHold.when.all.length, 3);

  const rNum1 = parseRuleText(
    'If whether the payee is new equals the number 1, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rNum1.when, { fact: 'counterparty.is_new', op: 'eq', value: 1 });

  const rBoolCmp = parseRuleText(
    'If whether the payee is new is at least 1, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rBoolCmp.when, { fact: 'counterparty.is_new', op: 'gte', value: 1 });

  const rStr7000 = parseRuleText(
    'If the event\'s amount equals the string "7000", then decline it as card testing and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rStr7000.when, { fact: 'event.amount', op: 'eq', value: '7000' });

  const rNeg = parseRuleText(
    'If the number of days since the customer first paid this payee is -5 or less, then hold it for the analysts as mule activity and keep checking the rest.'
  );
  assert.deepStrictEqual(rNeg.when, { fact: 'counterparty.first_seen_days', op: 'lte', value: -5 });

  const rBig = parseRuleText(
    'If the amount is 5000000000 or more, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rBig.when, { fact: 'event.amount', op: 'gte', value: 5000000000 });

  const rNewDevList = parseRuleText(
    'If the new device from the customer\'s latest device change is one of "D-1", "D-2", then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.deepStrictEqual(rNewDevList.when, { fact: 'f.new_device', op: 'in', value: ['D-1', 'D-2'] });

  const rResetList = parseRuleText(
    'If the customer\'s latest password reset was one of "CALL_CENTER", "BRANCH", then hold it for the analysts as an account takeover and keep checking the rest.'
  );
  assert.deepStrictEqual(rResetList.when, { fact: 'f.last_reset_method', op: 'in', value: ['CALL_CENTER', 'BRANCH'] });

  const rListThenSim = parseRuleText(
    'If the rail is one of NPSB, BEFTN, and the customer\'s SIM swap was 60 minutes ago or less, then decline it as an account takeover and don\'t check any further rules.'
  );
  assert.strictEqual(rListThenSim.when.all.length, 2);
  assert.deepStrictEqual(rListThenSim.when.all[0], { fact: 'event.rail', op: 'in', value: ['NPSB', 'BEFTN'] });

  for (const txt of [
    'If the bank\'s risk score is 80 or more, then decline it as an account takeover and don\'t check any further rules.',
    'If the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 45 minutes before this one is 3 or more, then decline it as an account takeover and don\'t check any further rules.',
    'If the total amount of card payments of the same card in the 30 minutes before this event is 5000 or more, then decline it as card testing and don\'t check any further rules.',
    'If the number of SIM swaps of the same customer in the 60 minutes before this event is 2 or more, then decline it as an account takeover and don\'t check any further rules.',
  ]) {
    const compiled = parseRuleText(txt);
    assert.ok(compiled && compiled.when);
  }
}

async function testPriorityTieBreakDisabledAndIsolation() {
  const sidA = 'S-ISO-A';
  const sidB = 'S-ISO-B';

  const rulesA = [
    {
      id: 'R-DISABLED', priority: 1, enabled: false,
      text: 'If the number of earlier bill payments of the same account in the 20 minutes before this event is 0 or more, then decline it as card testing and don\'t check any further rules.',
    },
    {
      id: 'R-TIE-B', priority: 10, enabled: true,
      text: 'If the amount is 1000 or more, then decline it as mule activity, freeze the account, and don\'t check any further rules.',
    },
    {
      id: 'R-TIE-A', priority: 10, enabled: true,
      text: 'If the payee is new, then hold it for the analysts as social engineering scam and keep checking the rest.',
    },
    {
      id: 'R-AFTER-STOP', priority: 20, enabled: true,
      text: 'If the amount is 500 or more, then hold it for the analysts as dormant reactivation and keep checking the rest.',
    },
  ];

  await handleEvent(baseStart(sidA, rulesA));
  await handleEvent(baseStart(sidB, [
    {
      id: 'R-CF-B', priority: 1, enabled: true,
      text: 'If the payee is a confirmed fraudster, then decline it as mule activity and don\'t check any further rules.',
    },
  ]));

  // In Session A: R-TIE-A runs before R-TIE-B (tie-break by id), R-TIE-B stops before R-AFTER-STOP,
  // and f.bills_20m from R-DISABLED must NOT appear in facts!
  const resA = await handleEvent(mkTransfer(sidA, 2, 1, { amount: 2000, cp_id: 'X-SHARED' }));
  assert.strictEqual(resA.body.decision, 'DECLINE');
  assert.deepStrictEqual(resA.body.matched_rules, ['R-TIE-A', 'R-TIE-B']);
  assert.deepStrictEqual(resA.body.reason_codes, ['SOCIAL_ENGINEERING_SCAM', 'MULE_ACTIVITY']);
  assert.deepStrictEqual(resA.body.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(resA.body.facts, 'f.bills_20m'), false);

  // Mark X-SHARED confirmed_fraud in Session A
  await handleEvent({ session_id: sidA, seq: 3, type: 'ANALYST_VERDICT', ts: makeTs(2), received_at: makeTs(2), ref_seq: 2, verdict: 'FRAUD' });

  // In Session B: A-1 must NOT be frozen, balance is still 100000, and X-SHARED is NOT confirmed_fraud!
  const resB = await handleEvent(mkTransfer(sidB, 2, 1, { amount: 2000, cp_id: 'X-SHARED' }));
  assert.strictEqual(resB.body.decision, 'APPROVE');
  assert.strictEqual(resB.body.balance_after, 98000);
  assert.strictEqual(resB.body.facts['counterparty.confirmed_fraud'], false);
}

async function testAll39FeaturesAnd8Builtins() {
  const sid = 'S-ALL-FEATURES';
  const rules = [
    { id: 'R1', priority: 1, enabled: true, text: 'If the number of different agents among MFS cash-outs of the same account in the 90 minutes before this event (also counting this event) is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R2', priority: 2, enabled: true, text: 'If the number of earlier bill payments of the same account in the 20 minutes before this event is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R3', priority: 3, enabled: true, text: 'If the number of earlier card payments of the same card in the 30 minutes before this event is 99 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R4', priority: 4, enabled: true, text: 'If the number of earlier card payments of the same card in the 5 minutes before this event is 99 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R5', priority: 5, enabled: true, text: 'If the number of earlier card payments of the same card in the 10 minutes before this event is 99 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R6', priority: 6, enabled: true, text: 'If the largest amount among card payments of the same card in the 120 minutes before this event (also counting this event) is 999999 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R7', priority: 7, enabled: true, text: 'If the largest amount among earlier card payments of the same card in the 30 minutes before this event is 999999 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R8', priority: 8, enabled: true, text: 'If the number of earlier card payments of the same card in the 15 minutes before this event is 99 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R9', priority: 9, enabled: true, text: 'If the number of earlier MFS cash-outs of the same customer in the 60 minutes before this event is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R10', priority: 10, enabled: true, text: 'If the largest amount among earlier MFS cash-outs of the same account in the 45 minutes before this event is 999999 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R11', priority: 11, enabled: true, text: 'If the number of earlier MFS cash-outs of the same account in the 10 minutes before this event is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R12', priority: 12, enabled: true, text: 'If the number of different account IDs among transfers to the same payee account in the 30 minutes before this event (also counting this event) is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    { id: 'R13', priority: 13, enabled: true, text: 'If the total amount of earlier transfers or logins of the same customer in the 60 minutes before this event is 999999 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R14', priority: 14, enabled: true, text: 'If the number of earlier transfers or MFS cash-outs of the same device whose amount is at least 10000 in the 60 minutes before this event is 99 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R15', priority: 15, enabled: true, text: 'If the number of earlier failed logins of the same device in the 30 minutes before this event is 99 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R16', priority: 16, enabled: true, text: 'If the number of different customers among earlier logins or transfers of the same device in the 60 minutes before this event is 99 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R17', priority: 17, enabled: true, text: 'If the number of different devices among earlier logins of the same customer in the 60 minutes before this event is 99 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R18', priority: 18, enabled: true, text: 'If the number of earlier failed logins of the same customer in the 25 minutes before this event is 99 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R19', priority: 19, enabled: true, text: 'If all of these: the customer failed to log in 99 or more times in the 20 minutes before this event, the customer failed to log in 99 or more times in the 30 minutes before this event, the customer failed to log in 99 or more times in the 45 minutes before this event, the customer failed to log in 99 or more times in the 60 minutes before this event, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R20', priority: 20, enabled: true, text: 'If the memo of the latest earlier transfer of the same account contains any of these, ignoring case: "ক্যাশ", "e\u0301", "", then hold it for the analysts as social engineering scam and keep checking the rest.' },
    { id: 'R21', priority: 21, enabled: true, text: 'If the memo of the latest earlier transfer or MFS cash-out of the same account is missing or null, then approve it with no fraud reason and keep checking the rest.' },
    { id: 'R22', priority: 22, enabled: true, text: 'If the customer\'s latest password reset method is one of "CALL_CENTER", then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R23', priority: 23, enabled: true, text: 'If all of these: the customer\'s latest device change was 0 minutes ago or less, the customer\'s latest failed login was 0 minutes ago or less, the customer\'s latest successful login was 0 minutes ago or less, the account\'s latest outgoing payment (transfer, MFS cash-out, card payment or bill payment) was 0 minutes ago or less, the customer\'s latest password reset was 0 minutes ago or less, the customer\'s latest SIM swap was 0 minutes ago or less, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R24', priority: 24, enabled: true, text: 'If the new device from the customer\'s latest device change is one of "D-NEW", then hold it for the analysts as account takeover and keep checking the rest.' },
    {
      id: 'R25', priority: 25, enabled: true,
      text: 'If ' + [10, 15, 20, 25, 30, 60]
        .map((n) => `the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the ${n} minutes before this one is 99 or more`)
        .join(', and ') + ', then hold it for the analysts as account takeover and keep checking the rest.',
    },
    { id: 'R26', priority: 26, enabled: true, text: 'If the total amount of transfers from the same account to new payees in the 90 minutes before this one is 999999 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
    {
      id: 'R27', priority: 27, enabled: true,
      text: 'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one (both ends of the window included), also counting this event, is 999999 or more, and ' +
        [15, 30, 60, 90]
          .map((n) => `the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the ${n} minutes before this one (both ends of the window included) is 999999 or more`)
          .join(', and ') +
        ', then hold it for the analysts as mule activity and keep checking the rest.',
    },
    {
      id: 'R28', priority: 28, enabled: true,
      text: 'If the number of different account IDs among earlier transfers to the same payee account in the 60 minutes before this event (both ends of the window included) is 99 or more, and the number of different account IDs among transfers to the same payee account in the 15 minutes before this event (also counting this event) is 99 or more, and the number of different account IDs among transfers to the same payee account in the 60 minutes before this event (also counting this event) is 99 or more, then hold it for the analysts as mule activity and keep checking the rest.',
    },
    { id: 'R29', priority: 29, enabled: true, text: 'If the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 99 or more, then hold it for the analysts as card testing and keep checking the rest.' },
    { id: 'R30', priority: 30, enabled: true, text: 'If the largest amount among earlier transfers of the same account in the 60 minutes before this event is 999999 or more, then hold it for the analysts as account takeover and keep checking the rest.' },
    { id: 'R31', priority: 31, enabled: true, text: 'If all of these: the available balance is 999999 or more, the hour in Dhaka is 23 or more, the geo is the customer\'s home geo, the amount as a percentage of the customer\'s average monthly outgoing is 500 or more, the payee is new, the number of days since the customer first paid this payee is 10 or more, the payee is a confirmed fraudster, the minutes since this customer last added this payee as a beneficiary is 0 or more, then hold it for the analysts as dormant reactivation and keep checking the rest.' },
    { id: 'R32', priority: 32, enabled: true, text: 'If the bank\'s imaginary risk score is 1 or more, then decline it as card testing and don\'t check any further rules.' },
  ];

  let seq = 1;
  assert.strictEqual((await handleEvent(baseStart(sid, rules))).status, 200);
  const send = async (ev) => {
    const r = await handleEvent({ session_id: sid, seq: ++seq, ...ev });
    assert.strictEqual(r.status, 200, `seq ${seq} failed: ${JSON.stringify(r)}`);
    return r;
  };

  await send({ type: 'LOGIN', ts: makeTs(1), received_at: makeTs(1), customer: CUST, device_id: 'D-1', geo: 'Dhaka', success: false });
  await send({ type: 'LOGIN', ts: makeTs(2), received_at: makeTs(2), customer: CUST, device_id: 'D-2', geo: 'Dhaka', success: true });
  await send({ type: 'DEVICE_CHANGE', ts: makeTs(3), received_at: makeTs(3), customer: CUST, old_device_id: 'D-1', new_device_id: 'D-NEW' });
  await send({ type: 'SIM_SWAP', ts: makeTs(4), received_at: makeTs(4), customer: CUST });
  await send({ type: 'PASSWORD_RESET', ts: makeTs(5), received_at: makeTs(5), customer: CUST, device_id: 'D-NEW', method: 'CALL_CENTER' });
  await send({ type: 'BENEFICIARY_ADD', ts: makeTs(6), received_at: makeTs(6), customer: CUST, beneficiary: { account_id: 'X-CP', bank: 'City', name: 'CP' } });
  await send({ type: 'MFS_CASHOUT', ts: makeTs(7), received_at: makeTs(7), customer: CUST, account_id: 'A-1', amount: 500, agent_id: 'AG-1', geo: 'Dhaka', memo: 'caf\u00e9' });
  await send({ type: 'CARD_TXN', ts: makeTs(8), received_at: makeTs(8), customer: CUST, account_id: 'A-1', amount: 50, card_id: 'CARD-1', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' });
  await send({ type: 'BILL_PAY', ts: makeTs(9), received_at: makeTs(9), customer: CUST, account_id: 'A-1', amount: 200, biller_category: 'ELECTRICITY' });
  await send({
    type: 'TRANSFER', ts: makeTs(10), received_at: makeTs(10), customer: CUST, account_id: 'A-1', amount: 12000, rail: 'NPSB', device_id: 'D-NEW', geo: 'Dhaka',
    counterparty: { account_id: 'X-CP', bank: 'City', name: 'CP', first_seen: null }, memo: 'ক\u09cdয\u09beশ e\u0301 test',
  });
  await send({ type: 'ANALYST_VERDICT', ts: makeTs(11), received_at: makeTs(11), ref_seq: seq, verdict: 'FRAUD' });

  const finalRes = await send({
    type: 'TRANSFER', ts: makeTs(20), received_at: makeTs(20), customer: CUST, account_id: 'A-1', amount: 3000, rail: 'NPSB', device_id: 'D-NEW', geo: 'Dhaka',
    counterparty: { account_id: 'X-CP', bank: 'City', name: 'CP', first_seen: '2026-12-01' }, memo: 'final',
  });

  const f = finalRes.body.facts;
  assert.strictEqual(Object.keys(f).length, 57);
  assert.strictEqual(f['unknown.fact'], undefined);
  assert.strictEqual(f['f.out_count_10m'], 1);
  assert.strictEqual(f['f.out_count_15m'], 4);
  assert.strictEqual(f['f.out_sum_30m'], 12750);
  assert.strictEqual(f['f.out_sum_30m_inc'], 15750);
  assert.strictEqual(f['f.out_new_sum_90m'], 12000);
  assert.strictEqual(f['f.last_memo'], 'ক\u09cdয\u09beশ e\u0301 test');
  assert.strictEqual(f['f.last_out_memo'], 'ক\u09cdয\u09beশ e\u0301 test');
  assert.strictEqual(f['f.last_reset_method'], 'CALL_CENTER');
  assert.strictEqual(f['f.new_device'], 'D-NEW');
  assert.strictEqual(f['f.mins_since_sim_swap'], 16);
  assert.strictEqual(f['f.dev_big_60m'], 1);
  assert.strictEqual(f['f.devices_60m'], 2);
  assert.strictEqual(f['f.failed_25m'], 1);
  assert.strictEqual(f['f.payers_60m'], 1);
  assert.strictEqual(f['f.senders_to_cp_60m'], 1);
  assert.strictEqual(f['f.card_30m'], null);
  assert.strictEqual(f['counterparty.confirmed_fraud'], true);
  assert.strictEqual(f['counterparty.first_seen_days'], 9);
  assert.strictEqual(f['counterparty.mins_since_beneficiary_add'], 14);
  assert.strictEqual(f['txn.geo_is_home'], true);
  assert.strictEqual(f['txn.amount_pct_of_monthly_avg'], 15);
  assert.ok(finalRes.body.matched_rules.includes('R20'));
  assert.ok(finalRes.body.matched_rules.includes('R22'));
  assert.ok(finalRes.body.matched_rules.includes('R24'));
  assert.ok(!finalRes.body.matched_rules.includes('R32'));

  const cardRes = await send({
    type: 'CARD_TXN', ts: makeTs(21), received_at: makeTs(21), customer: CUST, account_id: 'A-1', amount: 800, card_id: 'CARD-1',
    merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'ONLINE',
  });
  assert.strictEqual(cardRes.body.facts['f.card_30m'], 1);
  assert.strictEqual(cardRes.body.facts['f.small_card_10m'], 0);
  assert.strictEqual(cardRes.body.facts['f.card_max_120m'], 800);
  assert.strictEqual(cardRes.body.facts['f.card_max_30m'], 50);
  assert.strictEqual(cardRes.body.facts['txn.geo_is_home'], null);
}

async function testValidation422FreezeAndConcurrency() {
  const sid = 'S-ERR';
  assert.strictEqual((await handleEvent({ type: 'LOGIN' })).body.error, 'MISSING_FIELD');
  assert.strictEqual((await handleEvent({ session_id: sid, seq: 1, type: 123, ts: '2026-12-10T22:00:00+06:00', received_at: '2026-12-10T22:00:00+06:00' })).body.error, 'INVALID_FIELD');
  assert.strictEqual((await handleEvent({ session_id: sid, seq: 1, type: 'BOGUS', ts: '2026-12-10T22:00:00+06:00', received_at: '2026-12-10T22:00:00+06:00' })).body.error, 'UNKNOWN_TYPE');
  assert.strictEqual((await handleEvent({ session_id: sid, seq: 2, type: 'SESSION_END', ts: '2026-12-10T22:00:00+06:00', received_at: '2026-12-10T22:00:00+06:00' })).body.error, 'UNKNOWN_SESSION');

  const badStart = baseStart(sid, [{ id: 'BAD', priority: 1, enabled: true, text: 'no outcome here' }], { default: { decision: 'HOLD', reason: 'NONE' }, holdCapacity: 2 });
  assert.strictEqual((await handleEvent(badStart)).status, 422);
  assert.strictEqual((await handleEvent(badStart)).status, 422);
  assert.strictEqual((await handleEvent(mkTransfer(sid, 2, 1, { account_id: 'A-999' }))).body.error, 'UNKNOWN_ACCOUNT');
  const r2 = await handleEvent(mkTransfer(sid, 2, 2, { rail: 'INTERNAL', cp_id: 'A-2', amount: 10000 }));
  assert.strictEqual(r2.body.decision, 'HOLD');

  const badUpd = { session_id: sid, seq: 3, type: 'RULES_UPDATE', ts: makeTs(3), received_at: makeTs(3), rules: { version: 'R-BAD', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'X', priority: 1, enabled: true, text: 'invalid' }] } };
  assert.strictEqual((await handleEvent(badUpd)).status, 422);
  assert.strictEqual((await handleEvent(badUpd)).status, 422);
  assert.strictEqual((await handleEvent({ ...badUpd, ts: makeTs(4) })).status, 409);
  assert.deepStrictEqual(await handleEvent(mkTransfer(sid, 2, 2, { rail: 'INTERNAL', cp_id: 'A-2', amount: 10000 })), r2);

  await handleEvent({
    session_id: sid, seq: 4, type: 'RULES_UPDATE', ts: makeTs(4), received_at: makeTs(4),
    rules: { version: 'R-FRZ', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R-F', priority: 1, enabled: true, text: 'If the amount is 5000 or more, then decline it as an account takeover, freeze the account, and don\'t check any further rules.' }] },
  });
  const dec = await handleEvent(mkTransfer(sid, 5, 5, { amount: 5000, cp_id: 'X-EVIL' }));
  assert.strictEqual(dec.body.decision, 'DECLINE');
  assert.deepStrictEqual(dec.body.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);

  const frozenOut = await handleEvent(mkTransfer(sid, 6, 6, { amount: 100 }));
  assert.strictEqual(frozenOut.body.decision, 'DECLINE');
  assert.deepStrictEqual(frozenOut.body.reason_codes, ['ACCOUNT_FROZEN']);

  const salIn = await handleEvent({ session_id: sid, seq: 7, type: 'SALARY_CREDIT', ts: makeTs(7), received_at: makeTs(7), customer: CUST, account_id: 'A-1', amount: 25000, source: 'Acme' });
  assert.strictEqual(salIn.body.decision, 'APPROVE');
  assert.strictEqual(salIn.body.balance_after, 115000);

  await handleEvent({ session_id: sid, seq: 8, type: 'ANALYST_VERDICT', ts: makeTs(8), received_at: makeTs(8), ref_seq: 5, verdict: 'FRAUD' });
  await handleEvent({
    session_id: sid, seq: 9, type: 'RULES_UPDATE', ts: makeTs(9), received_at: makeTs(9),
    rules: { version: 'R-CF', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R-CF', priority: 1, enabled: true, text: 'If the payee is a confirmed fraudster, then decline it as an account takeover and don\'t check any further rules.' }] },
  });
  const c2 = await handleEvent(mkTransfer(sid, 10, 10, { customer: CUST2, account_id: 'A-2', amount: 100, cp_id: 'X-EVIL' }));
  assert.strictEqual(c2.body.decision, 'DECLINE');
  assert.deepStrictEqual(c2.body.matched_rules, ['R-CF']);

  assert.deepStrictEqual(await handleEvent(mkTransfer(sid, 2, 2, { rail: 'INTERNAL', cp_id: 'A-2', amount: 10000 })), r2);

  // Concurrent rush-hour burst of 30 requests on A-1 -> exact A-1 & A-2 balances
  const sidRush = 'S-RUSH';
  await handleEvent(baseStart(sidRush, [
    { id: 'R-HOLD', priority: 1, enabled: true, text: 'If the amount is 5000 or more, then hold it for the analysts as mule activity and keep checking the rest.' },
  ], {
    holdCapacity: 2,
    accounts: [
      { account_id: 'A-1', customer_id: 'C-1', balance: 100000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 0 },
    ],
  }));
  const rushRes = await Promise.all(
    Array.from({ length: 30 }, (_, i) => handleEvent(mkTransfer(sidRush, i + 2, i + 1, { rail: 'INTERNAL', cp_id: 'A-2', amount: 5000 })))
  );
  assert.strictEqual(rushRes.filter((r) => r.body.decision === 'HOLD').length, 2);
  assert.strictEqual(rushRes.filter((r) => r.body.decision === 'APPROVE' && r.body.reason_codes[0] === 'HOLD_CAPACITY_EXCEEDED').length, 18);
  assert.strictEqual(rushRes.filter((r) => r.body.decision === 'DECLINE' && r.body.reason_codes[0] === 'INSUFFICIENT_FUNDS').length, 10);

  await handleEvent({ session_id: sidRush, seq: 32, type: 'ANALYST_VERDICT', ts: makeTs(40), received_at: makeTs(40), ref_seq: 2, verdict: 'FRAUD' });
  await handleEvent({ session_id: sidRush, seq: 33, type: 'ANALYST_VERDICT', ts: makeTs(41), received_at: makeTs(41), ref_seq: 3, verdict: 'LEGIT' });
  const nextHourHold = await handleEvent(mkTransfer(sidRush, 34, 65, { rail: 'INTERNAL', cp_id: 'A-2', amount: 5000 }));
  assert.strictEqual(nextHourHold.body.decision, 'HOLD');
  assert.strictEqual(nextHourHold.body.balance_after, 0);
  const a2Spend = await handleEvent(mkTransfer(sidRush, 35, 66, { customer: CUST2, account_id: 'A-2', amount: 95000 }));
  assert.strictEqual(a2Spend.body.balance_after, 0);
}

async function testMultiGapOOOAndHTTP() {
  const port = 34568;
  const srv = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server start timeout')), 5000);
    srv.stdout.on('data', (d) => {
      if (d.toString().includes('listening')) {
        clearTimeout(t);
        resolve();
      }
    });
  });

  const req = (method, p, rawBody) =>
    new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      r.on('error', reject);
      if (rawBody !== undefined) r.write(rawBody);
      r.end();
    });

  try {
    const h = await req('GET', '/health');
    assert.strictEqual(h.status, 200);
    assert.deepStrictEqual(h.body, { status: 'ok' });

    assert.strictEqual((await req('POST', '/decide', '{bad json')).body.error, 'MALFORMED_JSON');
    assert.strictEqual((await req('POST', '/decide', '[]')).body.error, 'MALFORMED_JSON');

    const sid = 'S-HTTP-GAP';
    assert.strictEqual((await req('POST', '/decide', JSON.stringify(baseStart(sid, [], { gapTimeoutMs: 250 })))).status, 200);

    const t0 = Date.now();
    const oddSeqs = [3, 5, 7, 9, 11, 13];
    const pOdds = oddSeqs.map((s) => req('POST', '/decide', JSON.stringify(mkTransfer(sid, s, s, { amount: 100 }))));
    const pDup3 = req('POST', '/decide', JSON.stringify(mkTransfer(sid, 3, 3, { amount: 100 })));
    const mis3 = await req('POST', '/decide', JSON.stringify(mkTransfer(sid, 3, 3, { amount: 999 })));
    assert.strictEqual(mis3.status, 409);
    assert.strictEqual(mis3.body.error, 'PAYLOAD_MISMATCH');

    const resOdds = await Promise.all([...pOdds, pDup3]);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `Multi-gap took ${elapsed}ms, expected bounded by ~250ms!`);
    assert.deepStrictEqual(resOdds[0], resOdds[resOdds.length - 1]);
    assert.strictEqual(resOdds[5].body.balance_after, 99400);

    for (const dropped of [2, 4, 6, 8, 10, 12]) {
      const stale = await req('POST', '/decide', JSON.stringify(mkTransfer(sid, dropped, dropped, { amount: 100 })));
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.body.error, 'STALE_SEQ');
    }
  } finally {
    srv.kill();
  }
}

(async () => {
  await testNight0();
  await testRuleCompilerEdgeCases();
  await testPriorityTieBreakDisabledAndIsolation();
  await testAll39FeaturesAnd8Builtins();
  await testValidation422FreezeAndConcurrency();
  await testMultiGapOOOAndHTTP();
  console.log('ALL TORTURE TESTS PASSED');
})();