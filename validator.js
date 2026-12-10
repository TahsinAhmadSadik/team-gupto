'use strict';

const EVENT_TYPES = new Set([
  'SESSION_START', 'SESSION_END', 'RULES_UPDATE',
  'LOGIN', 'DEVICE_CHANGE', 'SIM_SWAP', 'PASSWORD_RESET', 'BENEFICIARY_ADD',
  'TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY',
  'SALARY_CREDIT', 'REMITTANCE_IN', 'ANALYST_VERDICT',
]);

const MONEY_IN_TYPES = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT_TYPES = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);
const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isPlainObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.length > 0;
const isStr = (v) => typeof v === 'string';
const isPosInt = (v) => Number.isInteger(v) && v > 0;
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

function isValidTs(v) {
  if (typeof v !== 'string' || !TS_RE.test(v)) return false;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) return false;
  // Verify calendar rollover did not occur (e.g., Feb 30)
  const shifted = new Date(ms + 6 * 3600 * 1000).toISOString().slice(0, 19);
  return shifted === v.slice(0, 19);
}

function isValidDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const ms = Date.parse(v + 'T00:00:00Z');
  if (Number.isNaN(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === v;
}

function err(status, code) {
  return { ok: false, status, code };
}

function hasMissing(obj, keys) {
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k) || obj[k] === null || obj[k] === undefined) {
      return true;
    }
  }
  return false;
}

function validateCustomer(c) {
  if (!isPlainObj(c)) return 'INVALID_FIELD';
  if (hasMissing(c, ['id', 'segment', 'age_band', 'account_age_days', 'last_active_days', 'avg_monthly_out', 'home_geo'])) {
    return 'MISSING_FIELD';
  }
  if (!isNonEmptyStr(c.id) || !isNonEmptyStr(c.home_geo)) return 'INVALID_FIELD';
  if (!SEGMENTS.has(c.segment) || !AGE_BANDS.has(c.age_band)) return 'INVALID_FIELD';
  if (!isNonNegInt(c.account_age_days) || !isNonNegInt(c.last_active_days) || !isNonNegInt(c.avg_monthly_out)) {
    return 'INVALID_FIELD';
  }
  return null;
}

function validateEvent(ev, session) {
  if (!isPlainObj(ev)) return err(400, 'MALFORMED_JSON');

  // 1. Envelope presence & type
  if (hasMissing(ev, ['session_id', 'seq', 'type', 'ts', 'received_at'])) {
    return err(400, 'MISSING_FIELD');
  }
  if (!isNonEmptyStr(ev.session_id) || !isPosInt(ev.seq) || !isValidTs(ev.ts) || !isValidTs(ev.received_at)) {
    return err(400, 'INVALID_FIELD');
  }
  if (typeof ev.type !== 'string') {
    return err(400, 'INVALID_FIELD');
  }
  if (!EVENT_TYPES.has(ev.type)) {
    return err(400, 'UNKNOWN_TYPE');
  }

  // 2. Session existence rules
  if (ev.type === 'SESSION_START') {
    if (ev.seq !== 1) return err(400, 'INVALID_FIELD');
  } else if (!session) {
    return err(400, 'UNKNOWN_SESSION');
  }

  // 3. Per-event-type schema & field validation
  switch (ev.type) {
    case 'SESSION_START': {
      if (hasMissing(ev, ['config'])) return err(400, 'MISSING_FIELD');
      const cfg = ev.config;
      if (!isPlainObj(cfg)) return err(400, 'INVALID_FIELD');
      if (hasMissing(cfg, ['night_start', 'night_end', 'hold_capacity_per_hour', 'gap_timeout_ms', 'accounts', 'rules'])) {
        return err(400, 'MISSING_FIELD');
      }
      if (!isValidTs(cfg.night_start) || !isValidTs(cfg.night_end) || !isNonNegInt(cfg.hold_capacity_per_hour) || !isPosInt(cfg.gap_timeout_ms)) {
        return err(400, 'INVALID_FIELD');
      }
      if (!Array.isArray(cfg.accounts) || !isPlainObj(cfg.rules)) return err(400, 'INVALID_FIELD');
      for (const a of cfg.accounts) {
        if (!isPlainObj(a) || hasMissing(a, ['account_id', 'customer_id', 'balance'])) return err(400, 'MISSING_FIELD');
        if (!isNonEmptyStr(a.account_id) || !isNonEmptyStr(a.customer_id) || !Number.isInteger(a.balance)) return err(400, 'INVALID_FIELD');
      }
      break;
    }

    case 'RULES_UPDATE': {
      if (hasMissing(ev, ['rules'])) return err(400, 'MISSING_FIELD');
      if (!isPlainObj(ev.rules)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'SESSION_END':
      break;

    case 'ANALYST_VERDICT': {
      if (hasMissing(ev, ['ref_seq', 'verdict'])) return err(400, 'MISSING_FIELD');
      if (!isPosInt(ev.ref_seq) || !VERDICTS.has(ev.verdict)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'LOGIN': {
      if (hasMissing(ev, ['customer', 'device_id', 'geo', 'success'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.device_id) || !isNonEmptyStr(ev.geo) || typeof ev.success !== 'boolean') return err(400, 'INVALID_FIELD');
      break;
    }

    case 'DEVICE_CHANGE': {
      if (hasMissing(ev, ['customer', 'old_device_id', 'new_device_id'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.old_device_id) || !isNonEmptyStr(ev.new_device_id)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'SIM_SWAP': {
      if (hasMissing(ev, ['customer'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      break;
    }

    case 'PASSWORD_RESET': {
      if (hasMissing(ev, ['customer', 'device_id', 'method'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.device_id) || !isNonEmptyStr(ev.method)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'BENEFICIARY_ADD': {
      if (hasMissing(ev, ['customer', 'beneficiary'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isPlainObj(ev.beneficiary)) return err(400, 'INVALID_FIELD');
      if (hasMissing(ev.beneficiary, ['account_id', 'bank', 'name'])) return err(400, 'MISSING_FIELD');
      if (!isNonEmptyStr(ev.beneficiary.account_id) || !isNonEmptyStr(ev.beneficiary.bank) || !isStr(ev.beneficiary.name)) {
        return err(400, 'INVALID_FIELD');
      }
      break;
    }

    case 'TRANSFER': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'rail', 'device_id', 'geo', 'counterparty'])) {
        return err(400, 'MISSING_FIELD');
      }
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !RAILS.has(ev.rail) || !isNonEmptyStr(ev.device_id) || !isNonEmptyStr(ev.geo)) {
        return err(400, 'INVALID_FIELD');
      }
      if (ev.memo !== undefined && ev.memo !== null && !isStr(ev.memo)) return err(400, 'INVALID_FIELD');
      const cp = ev.counterparty;
      if (!isPlainObj(cp)) return err(400, 'INVALID_FIELD');
      if (hasMissing(cp, ['account_id', 'bank', 'name']) || !Object.prototype.hasOwnProperty.call(cp, 'first_seen')) {
        return err(400, 'MISSING_FIELD');
      }
      if (!isNonEmptyStr(cp.account_id) || !isNonEmptyStr(cp.bank) || !isStr(cp.name)) return err(400, 'INVALID_FIELD');
      if (cp.first_seen !== null && !isValidDate(cp.first_seen)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'MFS_CASHOUT': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'agent_id', 'geo'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !isNonEmptyStr(ev.agent_id) || !isNonEmptyStr(ev.geo)) {
        return err(400, 'INVALID_FIELD');
      }
      if (ev.memo !== undefined && ev.memo !== null && !isStr(ev.memo)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'CARD_TXN': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'card_id', 'merchant', 'entry_mode'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !isNonEmptyStr(ev.card_id) || !ENTRY_MODES.has(ev.entry_mode)) {
        return err(400, 'INVALID_FIELD');
      }
      if (!isPlainObj(ev.merchant)) return err(400, 'INVALID_FIELD');
      if (hasMissing(ev.merchant, ['id', 'category', 'country'])) return err(400, 'MISSING_FIELD');
      if (!isNonEmptyStr(ev.merchant.id) || !isNonEmptyStr(ev.merchant.category) || !isNonEmptyStr(ev.merchant.country)) {
        return err(400, 'INVALID_FIELD');
      }
      break;
    }

    case 'BILL_PAY': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'biller_category'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !isNonEmptyStr(ev.biller_category)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'SALARY_CREDIT': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'source'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !isNonEmptyStr(ev.source)) return err(400, 'INVALID_FIELD');
      break;
    }

    case 'REMITTANCE_IN': {
      if (hasMissing(ev, ['customer', 'account_id', 'amount', 'source_country'])) return err(400, 'MISSING_FIELD');
      const ce = validateCustomer(ev.customer);
      if (ce) return err(400, ce);
      if (!isNonEmptyStr(ev.account_id) || !isPosInt(ev.amount) || !isNonEmptyStr(ev.source_country)) return err(400, 'INVALID_FIELD');
      break;
    }
  }

  // 4. Account existence check on money events
  if (MONEY_IN_TYPES.has(ev.type) || MONEY_OUT_TYPES.has(ev.type)) {
    if (!session.accounts.has(ev.account_id)) return err(400, 'UNKNOWN_ACCOUNT');
    if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !session.accounts.has(ev.counterparty.account_id)) {
      return err(400, 'UNKNOWN_ACCOUNT');
    }
  }

  return { ok: true };
}

module.exports = { validateEvent, MONEY_IN_TYPES, MONEY_OUT_TYPES };