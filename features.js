'use strict';
/**
 * Facts & features (Rule Language §1.5, §1.6, §2).
 * ctx = { session, event, type, t (ms), acct }
 * Every function returns a value or `undefined` (= missing).
 */

const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const MONEY_OUT = new Set(OUT);
const MIN = 60000;

// Keys shared between a past event and the current one.
const K = {
  acct: (e) => e.account_id,
  cust: (e) => (e.customer ? e.customer.id : undefined),
  card: (e) => e.card_id,
  dev: (e) => e.device_id,
  payee: (e) => (e.counterparty ? e.counterparty.account_id : undefined),
};

/** Matching history entries ({type,t,event}) in seq order; null when the current event has no key value. */
function collect(ctx, types, key, minutes, pred, inc) {
  const k = key(ctx.event);
  if (k === undefined || k === null) return null;
  const lo = minutes == null ? -Infinity : ctx.t - minutes * MIN;
  const out = [];
  for (const h of ctx.session.history) {
    if (!types.includes(h.type)) continue;
    if (key(h.event) !== k) continue;
    if (h.t < lo || h.t > ctx.t) continue;
    if (pred && !pred(h.event)) continue;
    out.push(h);
  }
  if (inc && types.includes(ctx.type) && (!pred || pred(ctx.event))) {
    out.push({ type: ctx.type, t: ctx.t, event: ctx.event });
  }
  return out;
}

const count = (types, key, minutes, pred) => (ctx) => {
  const c = collect(ctx, types, key, minutes, pred, false);
  return c ? c.length : undefined;
};
const sum = (types, key, minutes, pred, inc) => (ctx) => {
  const c = collect(ctx, types, key, minutes, pred, !!inc);
  if (!c) return undefined;
  let s = 0;
  for (const h of c) if (typeof h.event.amount === 'number') s += h.event.amount;
  return s;
};
const max = (types, key, minutes, pred, inc) => (ctx) => {
  const c = collect(ctx, types, key, minutes, pred, !!inc);
  if (!c) return undefined;
  let m;
  for (const h of c) if (typeof h.event.amount === 'number' && (m === undefined || h.event.amount > m)) m = h.event.amount;
  return m;
};
const distinct = (types, key, minutes, val, inc) => (ctx) => {
  const c = collect(ctx, types, key, minutes, null, !!inc);
  if (!c) return undefined;
  return new Set(c.map((h) => val(h.event))).size;
};
const since = (types, key, pred) => (ctx) => {
  const c = collect(ctx, types, key, null, pred, false);
  if (!c || !c.length) return undefined;
  return Math.floor((ctx.t - c[c.length - 1].t) / MIN);
};
const latestVal = (types, key, fn) => (ctx) => {
  const c = collect(ctx, types, key, null, null, false);
  if (!c || !c.length) return undefined;
  const v = fn(c[c.length - 1].event);
  return v === null ? undefined : v;
};

const REG = new Map();
const def = (name, fn) => REG.set('f.' + name, fn);
const failed = (e) => e.success === false;

def('agents_90m', distinct(['MFS_CASHOUT'], K.acct, 90, (e) => e.agent_id, true));
def('bills_20m', count(['BILL_PAY'], K.acct, 20));
def('card_30m', count(['CARD_TXN'], K.card, 30));
def('card_cnt_5m', count(['CARD_TXN'], K.card, 5));
def('card_count_10m', count(['CARD_TXN'], K.card, 10));
def('card_max_120m', max(['CARD_TXN'], K.card, 120, null, true));
def('card_max_30m', max(['CARD_TXN'], K.card, 30));
def('card_txn_15m', count(['CARD_TXN'], K.card, 15));
def('cash_count_60m', count(['MFS_CASHOUT'], K.cust, 60));
def('cash_max_45m', max(['MFS_CASHOUT'], K.acct, 45));
def('cashouts_10m', count(['MFS_CASHOUT'], K.acct, 10));
def('cp_senders_30m', distinct(['TRANSFER'], K.payee, 30, (e) => e.account_id, true));
def('cust_amt_60m', sum(['TRANSFER', 'LOGIN'], K.cust, 60));
def('dev_big_60m', count(['TRANSFER', 'MFS_CASHOUT'], K.dev, 60, (e) => typeof e.amount === 'number' && e.amount >= 10000));
def('dev_fail_30m', count(['LOGIN'], K.dev, 30, failed));
def('dev_people_60m', distinct(['LOGIN', 'TRANSFER'], K.dev, 60, (e) => (e.customer ? e.customer.id : undefined)));
def('devices_60m', distinct(['LOGIN'], K.cust, 60, (e) => e.device_id));
def('failed_25m', count(['LOGIN'], K.cust, 25, failed));
for (const n of [20, 30, 45, 60]) def(`failed_logins_${n}m`, count(['LOGIN'], K.cust, n, failed));
def('last_memo', latestVal(['TRANSFER'], K.acct, (e) => e.memo));
def('last_out_memo', latestVal(['TRANSFER', 'MFS_CASHOUT'], K.acct, (e) => e.memo));
def('last_reset_method', latestVal(['PASSWORD_RESET'], K.cust, (e) => e.method));
def('mins_since_device_change', since(['DEVICE_CHANGE'], K.cust));
def('mins_since_fail', since(['LOGIN'], K.cust, failed));
def('mins_since_login', since(['LOGIN'], K.cust, (e) => e.success === true));
def('mins_since_out', since(OUT, K.acct));
def('mins_since_reset', since(['PASSWORD_RESET'], K.cust));
def('mins_since_sim_swap', since(['SIM_SWAP'], K.cust));
def('new_device', latestVal(['DEVICE_CHANGE'], K.cust, (e) => e.new_device_id));
def('out_cnt_60m', count(OUT, K.acct, 60));
for (const n of [10, 15, 20, 25, 30]) def(`out_count_${n}m`, count(OUT, K.acct, n));
def('out_new_sum_90m', sum(['TRANSFER'], K.acct, 90, (e) => !e.counterparty || e.counterparty.first_seen == null));
def('out_sum_30m_inc', sum(OUT, K.acct, 30, null, true));
for (const n of [15, 30, 60, 90]) def(`out_sum_${n}m`, sum(OUT, K.acct, n));
def('payers_60m', distinct(['TRANSFER'], K.payee, 60, (e) => e.account_id));
def('senders_15m', distinct(['TRANSFER'], K.payee, 15, (e) => e.account_id, true));
def('senders_to_cp_60m', distinct(['TRANSFER'], K.payee, 60, (e) => e.account_id, true));
def('small_card_10m', count(['CARD_TXN'], K.card, 10, (e) => typeof e.amount === 'number' && e.amount <= 100));
def('tr_max_60m', max(['TRANSFER'], K.acct, 60));

const dayNum = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN;
};

const BUILTIN = {
  'account.balance': (c) => (MONEY_OUT.has(c.type) ? c.acct.balance : undefined),
  'txn.hour': (c) => (MONEY_OUT.has(c.type) ? parseInt(c.event.ts.slice(11, 13), 10) : undefined),
  'txn.geo_is_home': (c) =>
    MONEY_OUT.has(c.type) && typeof c.event.geo === 'string' ? c.event.geo === c.event.customer.home_geo : undefined,
  'txn.amount_pct_of_monthly_avg': (c) => {
    if (!MONEY_OUT.has(c.type)) return undefined;
    const avg = Math.max(1, c.event.customer.avg_monthly_out);
    return Number((BigInt(c.event.amount) * 100n) / BigInt(avg));
  },
  'counterparty.is_new': (c) => (c.type === 'TRANSFER' ? c.event.counterparty.first_seen === null : undefined),
  'counterparty.first_seen_days': (c) => {
    if (c.type !== 'TRANSFER') return undefined;
    const fs = c.event.counterparty.first_seen;
    if (typeof fs !== 'string') return undefined;
    return Math.round(dayNum(c.event.ts) - dayNum(fs));
  },
  'counterparty.confirmed_fraud': (c) =>
    c.type === 'TRANSFER' ? c.session.confirmedFraud.has(c.event.counterparty.account_id) : undefined,
  'counterparty.mins_since_beneficiary_add': (c) => {
    if (c.type !== 'TRANSFER') return undefined;
    const cid = K.cust(c.event);
    if (cid === undefined || cid === null) return undefined;
    const cp = c.event.counterparty.account_id;
    let last;
    for (const h of c.session.history) {
      if (h.type !== 'BENEFICIARY_ADD' || K.cust(h.event) !== cid) continue;
      if (h.event.beneficiary && h.event.beneficiary.account_id === cp && h.t <= c.t) last = h;
    }
    return last ? Math.floor((c.t - last.t) / MIN) : undefined;
  },
};

function eventPath(ev, path) {
  let cur = ev;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = cur[k];
  }
  return cur === null ? undefined : cur;
}

function computeFact(name, ctx) {
  if (name.startsWith('event.')) return eventPath(ctx.event, name.slice(6));
  const b = BUILTIN[name];
  if (b) return b(ctx);
  const f = REG.get(name);
  return f ? f(ctx) : undefined;
}

/** Built-in facts and f.* features that appear in the response `facts` (never event.*). */
function isListedFact(name) {
  return Object.prototype.hasOwnProperty.call(BUILTIN, name) || REG.has(name);
}

module.exports = { computeFact, isListedFact, MONEY_OUT };
