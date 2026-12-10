'use strict';
/**
 * Deterministic compiler for the risk desk's spoken rules (Rule Language §1.7).
 * No LLM, no network. Pipeline for one rule text:
 *   1. protect quoted strings and drop parentheticals
 *   2. pull out the outcome (decision / reason / freeze / stop)
 *   3. protect lists ("is one of ...")
 *   4. parse the condition: groups (both/either/all of these/N things/not) + leaves
 *   5. leaf = fact (by meaning) + operator + value
 */
const crypto = require('crypto');
const features = require('./features');

class CompileError extends Error {}

const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);

const REASON_PATTERNS = [
  [/\bas(?:\s+an?)?\s+account takeover\b/i, 'ACCOUNT_TAKEOVER'],
  [/\bas(?:\s+an?)?\s+mule activity\b/i, 'MULE_ACTIVITY'],
  [/\bas(?:\s+an?)?\s+social engineering scam\b/i, 'SOCIAL_ENGINEERING_SCAM'],
  [/\bas(?:\s+an?)?\s+card testing\b/i, 'CARD_TESTING'],
  [/\bas(?:\s+an?)?\s+dormant reactivation\b/i, 'DORMANT_REACTIVATION'],
  [/\bwith\s+no\s+fraud\s+reason\b/i, 'NONE'],
];

// ---------------------------------------------------------------- text helpers

function cleanCond(x) {
  let prev;
  x = x.replace(/\s+/g, ' ');
  do {
    prev = x;
    x = x.trim().replace(/^[\s,;:.!?]+|[\s,;:.!?]+$/g, '');
    x = x.replace(/(?:\s*,){2,}/g, ',');
    x = x.replace(/\s+(?:then|and|but|so|also|plus)$/i, '').replace(/^(?:then|and|but|so)\s+/i, '');
  } while (x !== prev);
  return x;
}

const GLUE_RE =
  /^(?:and\s+)?(?:on top of (?:both of )?(?:those|these|that|them|all (?:of )?(?:that|those|these))|in addition(?: to (?:that|those|these))?|additionally|also|plus|besides|as well)\b[,:]?\s*/i;
const LEAD_RE =
  /^(?:if|when|whenever|in case|provided that|provided|where|as long as|as soon as|so long as|given that|once|in the event that|should)\s+/i;

function stripGlue(x) {
  let prev;
  do {
    prev = x;
    x = x.replace(GLUE_RE, '');
    x = cleanCond(x);
  } while (x !== prev);
  return x;
}

function isGlueSentence(p) {
  if (/\d|⟦/.test(p)) return false;
  if (/\b(?:that|it|this|this condition|these conditions|the rule|all of that|all of these|all of those|both of these|both of those|the above)\s+(?:matches|applies|happens|fires|triggers|is true|are true|is met|are met|holds|hold)\b/i.test(p)) return true;
  return p.split(/\s+/).length <= 1;
}

// ---------------------------------------------------------------- outcome

function extractOutcome(input) {
  let s = input;
  const rm = (re) => {
    const m = re.exec(s);
    if (!m) return null;
    s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length);
    return m;
  };
  let stop = null;
  if (rm(/(?:,\s*)?(?:\band\s+)?(?:don't|do not|dont)\s+check\s+(?:any\s+)?further\s+rules/i)) stop = true;
  else if (rm(/(?:,\s*)?(?:\band\s+)?keep\s+checking\s+the\s+rest(?:\s+of\s+the\s+rules)?/i)) stop = false;
  const freezeSaid = !!rm(/(?:,\s*)?(?:\band\s+)?freeze\s+the\s+account/i);
  let reason = null;
  for (const [re, code] of REASON_PATTERNS) {
    if (rm(re)) {
      reason = code;
      break;
    }
  }
  let dm = rm(/\b(approve|hold|decline)\s+(?:it|this(?:\s+(?:event|transaction|payment|transfer))?|the\s+(?:event|transaction|payment|transfer))\b(?:\s+for\s+the\s+analysts)?/i);
  if (!dm) {
    const re = /\b(approve|hold|decline)\b(?:\s+for\s+the\s+analysts)?/gi;
    let m;
    while ((m = re.exec(s))) {
      const before = s.slice(Math.max(0, m.index - 20), m.index);
      const after = s.slice(m.index + m[0].length);
      if (/\bthings\s+$/i.test(before) || /^\s*:/.test(after)) continue;
      dm = m;
    }
    if (dm) s = s.slice(0, dm.index) + ' ' + s.slice(dm.index + dm[0].length);
  }
  if (!dm) throw new CompileError('no decision found');
  const decision = dm[1].toUpperCase();
  return {
    decision,
    reason: reason || 'NONE',
    freeze: freezeSaid && decision === 'DECLINE',
    stop: stop === true,
    rest: s,
  };
}

// ---------------------------------------------------------------- lists

const ELEM_RE = /^\s*(⟦s\d+⟧|the number\s+-?\d+|the string\s*⟦s\d+⟧|the boolean\s+(?:true|false)|(?:18-25|26-35|36-45|46-59|60\+)(?=\s|$|[,;.!?])|-?\d+\b|true\b|false\b|null\b|[A-Z][A-Z0-9_+-]*\b)/;

function elemValue(tok, ctx) {
  let m;
  if ((m = /^the number\s+(-?\d+)$/.exec(tok))) return Number(m[1]);
  if ((m = /⟦s(\d+)⟧/.exec(tok))) return ctx.strings[+m[1]];
  if ((m = /^the boolean\s+(true|false)$/.exec(tok))) return m[1] === 'true';
  if (/^(?:18-25|26-35|36-45|46-59|60\+)$/.test(tok)) return tok;
  if (/^-?\d+$/.test(tok)) return Number(tok);
  if (tok === 'true') return true;
  if (tok === 'false') return false;
  if (tok === 'null') return null;
  return tok;
}

function protectLists(str, ctx) {
  const PH = /\b(is not one of|is one of|are one of|was one of|is none of|are none of|contains any of these(?:\s+\w+)?,?\s*ignoring case|contains any of the following,?\s*ignoring case|contains any,?\s*ignoring case|contains any of these|contains any of the following|contains any of|is any of)\b\s*(?:(?:these|the following)\b)?\s*[:,]?\s*/gi;
  let out = '';
  let pos = 0;
  let m;
  while ((m = PH.exec(str))) {
    const phrase = m[1].toLowerCase();
    const op = phrase.startsWith('contains') ? 'contains_any' : (phrase.includes('none') || phrase.includes('not one')) ? 'not_in' : 'in';
    let i = m.index + m[0].length;
    const values = [];
    const em = /^an empty list(?: of values)?(?:,? which is (?:never|always) true)?/i.exec(str.slice(i));
    if (em) {
      i += em[0].length;
    } else {
      let first = true;
      for (;;) {
        let j = i;
        if (!first) {
          const sm = /^\s*(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)/.exec(str.slice(i));
          if (!sm) break;
          j = i + sm[0].length;
        }
        const el = ELEM_RE.exec(str.slice(j));
        if (!el) break;
        if (!first && /\b(?:and|or)\b/i.test(str.slice(i, j)) && (/^-?\d+$/.test(el[1]) || /^[A-Z][A-Z0-9_+-]*$/.test(el[1]))) {
          const afterEl = str.slice(j + el[0].length);
          if (/^\s+(?:or\s+(?:more|less)|minutes?\b|taka\b)/i.test(afterEl) || !/^\s*(?:$|[,;.!?]|(?:and|or|then|if|when|once)\b)/i.test(afterEl)) {
            break;
          }
        }
        values.push(elemValue(el[1], ctx));
        i = j + el[0].length;
        first = false;
      }
      if (!values.length) continue;
    }
    out += str.slice(pos, m.index) + ` ⟦l${ctx.lists.length}⟧ `;
    ctx.lists.push({ op, value: values });
    pos = i;
    PH.lastIndex = i;
  }
  return out + str.slice(pos);
}

// ---------------------------------------------------------------- grouping

const NO_SEP_NEXT = new Set([
  'more', 'less', 'mfs', 'card', 'bill', 'cash-out', 'cash-outs', 'login', 'logins', 'transfer', 'transfers', 'payment', 'payments',
  'null', 'missing', 'older', 'above', 'over', 'greater', 'fewer', 'higher', 'lower', 'below',
]);

function analyze(str) {
  const toks = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(str))) {
    toks.push({ raw: m[0], lw: m[0].toLowerCase().replace(/[,;:.!?]+$/, ''), start: m.index, end: m.index + m[0].length });
  }
  const stack = [];
  let listMode = false;
  const cuts = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = i + 1 < toks.length ? toks[i + 1].lw : '';
    let role = null;
    if (t.lw === 'both' && next !== 'of') stack.push({ sep: 'and', used: false });
    else if (t.lw === 'either') stack.push({ sep: 'or', used: false });
    else if ((t.lw === 'and' || t.lw === 'or') && i > 0 && !NO_SEP_NEXT.has(next)) {
      let consumed = false;
      while (stack.length) {
        const top = stack[stack.length - 1];
        if (top.used) {
          stack.pop();
          continue;
        }
        if (top.sep === t.lw) {
          top.used = true;
          consumed = true;
        }
        break;
      }
      if (!consumed && !stack.length && !listMode) role = 'top-' + t.lw;
    }
    if (role) cuts.push({ cutStart: t.start, cutEnd: t.end, role });
    if (/[,;]$/.test(t.raw)) {
      while (stack.length && stack[stack.length - 1].used) stack.pop();
      if (!stack.length && !listMode) cuts.push({ cutStart: t.end - 1, cutEnd: t.end, role: 'comma' });
    }
    if (/:$/.test(t.raw)) {
      while (stack.length && stack[stack.length - 1].used) stack.pop();
      if (!stack.length) listMode = true;
    }
  }
  return cuts.sort((a, b) => a.cutStart - b.cutStart);
}

function sliceAt(str, cuts) {
  const out = [];
  let last = 0;
  for (const c of cuts) {
    out.push(str.slice(last, c.cutStart));
    last = c.cutEnd;
  }
  out.push(str.slice(last));
  return out.map(cleanCond).filter(Boolean);
}

const splitTop = (str) => sliceAt(str, analyze(str).filter((c) => c.role === 'comma' || c.role === 'top-and'));

function splitItems(str) {
  if (str.includes(';')) return str.split(';').map(cleanCond).filter(Boolean);
  return sliceAt(str, analyze(str).filter((c) => c.role === 'comma' || c.role === 'top-and' || c.role === 'top-or'));
}

function splitFrame(str, sep) {
  const c = analyze(str).find((x) => x.role === 'top-' + sep);
  if (!c) return null;
  return [cleanCond(str.slice(0, c.cutStart)), cleanCond(str.slice(c.cutEnd))];
}

const ALL_LIST_RE =
  /^(?:(?:all|every one|each|both) of (?:these|the following|them)(?:\s+(?:conditions|things|items))?|(?:two|three|four|five|six|seven|eight|nine|ten|\d+) (?:of these )?things?(?: (?:come together|are true|all hold|hold|together|are all true|all come together|(?:are\s+)?met|must hold))?)\s*:?\s*(.*)$/i;
const ANY_LIST_RE = /^(?:any one|any|at least one|one) of (?:these|the following|them)(?:\s+(?:conditions|things|items))?\s*:?\s*(.*)$/i;

function parseCondition(str, ctx) {
  str = stripGlue(cleanCond(str));
  if (!str) return { all: [] };
  let m;
  if (/^all of an empty list of conditions\b/i.test(str)) return { all: [] };
  if (/^(?:any(?: one)?|at least one|one) of an empty list of conditions\b/i.test(str)) return { any: [] };

  const clauses = splitTop(str);
  if (clauses.length > 1) return { all: clauses.map((c) => parseCondition(c, ctx)) };
  const one = clauses[0] || str;

  if ((m = /^it is not the case that:?\s+(.+)$/i.exec(one))) return { not: parseCondition(m[1], ctx) };
  if ((m = ANY_LIST_RE.exec(one))) return { any: splitItems(m[1]).map((c) => parseCondition(c, ctx)) };
  if ((m = ALL_LIST_RE.exec(one))) return { all: splitItems(m[1]).map((c) => parseCondition(c, ctx)) };
  if ((m = /^both\s+(?!of\b)(.+)$/i.exec(one))) {
    const p = splitFrame(m[1], 'and');
    if (p) return { all: p.map((c) => parseCondition(c, ctx)) };
  }
  if ((m = /^either\s+(.+)$/i.exec(one))) {
    const p = splitFrame(m[1], 'or');
    if (p) return { any: p.map((c) => parseCondition(c, ctx)) };
  }
  return parseLeaf(one, ctx);
}

// ---------------------------------------------------------------- leaves

const WIN_RE = /\b(?:in|within|during|over|across|inside)\s+(?:the\s+)?(?:(?:last|past|previous|preceding)\s+)?(\d+)\s+minutes?\b/;
const SMALL_QUAL =
  /(?:(?:of|worth|for|with an amount of|whose amount is|each of|amount of)\s+)?(?:(?:at most|no more than)\s+100\b(?:\s+taka)?|100\b(?:\s+taka)?\s+or\s+less)/;
const BIG_QUAL =
  /(?:(?:of|worth|for|with an amount of|whose amount is|each of|amount of)\s+)?(?:at least\s+10000\b(?:\s+taka)?|10000\b(?:\s+taka)?\s+or\s+more)/;

function detectFact(s, W, inc, hasStr, hasListStr, smallQual, bigQual) {
  const T = (re) => re.test(s);
  const pick = (...c) => c.find((n) => features.isListedFact(n)) || c[0];
  const Wn = W == null ? 'x' : W;
  const login = T(/\blogins?\b|\blog(?:ged|ging|s)?\b|\bsign(?:ed|ing)?\s+in\b/);
  const failed = T(/\bfail/);
  const cashout = T(/\bcash-?\s?outs?\b/);
  const card = T(/\bcards?\b/);
  const bill = T(/\bbills?\b/);
  const transfer = T(/\btransfers?\b/);
  const outgoing = T(/\boutgoing\b/);
  const total = T(/\b(?:sum|combined|cumulative|altogether)\b/) || (T(/\btotal\b/) && !T(/\btotal\s+(?:number|count)\b/));
  const largest = T(/\b(?:largest|biggest|highest|maximum|max)\b/);
  const mins = T(/\bminutes?\b|\bago\b|\bsince\b/);

  if (transfer && total && T(/\bnever paid\b|\bnot paid\b|\bfirst time\b|\bnew payees?\b|\bfirst[_ ]seen\b/)) return pick(`f.out_new_sum_${Wn}m`);

  // profile
  if (!outgoing && !T(/\bpayee\b/) && T(/\baccount\b.*\b(?:old|age|opened|open)\b|\baccount age\b|\bage of the account\b/)) return 'event.customer.account_age_days';
  if (T(/\blast active\b|\blast activity\b|\binactive\b|\bwas active\b|\bactive\b.*\bdays?\b/)) return 'event.customer.last_active_days';
  if (T(/\bpercent(?:age)?\b|%/)) return 'txn.amount_pct_of_monthly_avg';
  if (T(/\baverage monthly\b|\bmonthly average\b|\bmonthly outgoing\b|\bavg\b/)) return 'event.customer.avg_monthly_out';
  if (T(/\bbalance\b|\bstill spend\b|\bcould spend\b|\bcan spend\b/)) return 'account.balance';
  if (T(/\bhour\b|\bo'?clock\b/)) return 'txn.hour';
  if (T(/\baged\b|\bage band\b|\bage group\b/)) return 'event.customer.age_band';
  if (T(/\bsegment\b|\b(?:student|salaried|elderly|expat family|expat_family)\b/) || (T(/\b(?:business|general)\b/) && T(/\bcustomers?\b/))) return 'event.customer.segment';

  // built-in counterparty facts
  if (T(/\bbeneficiar/) || T(/\b(?:added|saved)\b.*\bpayee\b|\bpayee\b.*\b(?:added|saved)\b/)) {
    if (mins) return 'counterparty.mins_since_beneficiary_add';
    return /\bbank\b/.test(s) ? 'event.beneficiary.bank' : /\bname\b/.test(s) ? 'event.beneficiary.name' : 'event.beneficiary.account_id';
  }
  if (T(/\bconfirmed\b|\bfraudster\b/)) return 'counterparty.confirmed_fraud';
  if (T(/\bdays?\b/) && T(/\bpayee\b|\bcounterparty\b|\bfirst paid\b|\bfirst seen\b/)) return 'counterparty.first_seen_days';
  if (T(/\bdate\b/) && T(/\bpayee\b|\bcounterparty\b/) && T(/\bfirst paid\b|\bfirst seen\b/)) return 'event.counterparty.first_seen';
  if (T(/\bnever paid\b|\bnot paid\b|\bhas not paid\b|\bhaven't paid\b|\bhasn't paid\b|\bfirst time\b|\bnew payee\b|\bpayee is new\b|\bis new\b|\bpaid before\b|\bbeen paid\b|\bnew counterparty\b/)) return 'counterparty.is_new';
  if (T(/\bhome\b|\busual (?:city|district|place|location|geo)\b/)) return (hasStr || hasListStr) ? 'event.customer.home_geo' : 'txn.geo_is_home';

  // features
  if (login && transfer && total) return pick(`f.cust_amt_${Wn}m`);
  if (T(/\bsim\b/)) return W != null ? 'unknown.fact' : 'f.mins_since_sim_swap';
  if (T(/\bdevice\b/) && T(/\b(?:chang|switch|replac|moved)/)) {
    if (W != null) return 'unknown.fact';
    if (T(/\bnew device\b/) && !mins) return 'f.new_device';
    return 'f.mins_since_device_change';
  }
  if (T(/\bpassword\b|\breset\b/)) {
    if (W != null) return 'unknown.fact';
    if (T(/\bmethod\b/) || ((hasStr || hasListStr) && !mins)) return 'f.last_reset_method';
    return 'f.mins_since_reset';
  }
  if (T(/\bmemo\b/) && T(/\b(?:latest|last|previous|most recent|earlier|prior)\b/)) return cashout ? 'f.last_out_memo' : 'f.last_memo';
  if (T(/\bdevice\b/) && T(/\b(?:different|distinct)\b/) && T(/\b(?:customers?|people|persons?|users?|owners)\b/)) return pick(`f.dev_people_${Wn}m`);
  if (login && T(/\b(?:different|distinct)\b/) && T(/\bdevices?\b/)) return pick(`f.devices_${Wn}m`);
  if (login) {
    if (failed) {
      if (W == null && mins) return 'f.mins_since_fail';
      if (T(/\bdevice\b/)) return pick(`f.dev_fail_${Wn}m`);
      return pick(`f.failed_logins_${Wn}m`, `f.failed_${Wn}m`);
    }
    if (W == null && mins) return 'f.mins_since_login';
    if (W != null) return 'unknown.fact';
  }
  if (T(/\bdevice\b/) && (transfer || cashout) && W != null) return bigQual ? pick(`f.dev_big_${Wn}m`) : 'unknown.fact';
  if (T(/\b(?:payee|recipient|beneficiary|counterparty)(?:\s+accounts?)?\b/) && T(/\b(?:different|distinct)\b/) && T(/\b(?:senders?|payers?|accounts?)\b/)) {
    if (W === 15) return 'f.senders_15m';
    if (W === 30) return 'f.cp_senders_30m';
    if (W === 60) return inc ? 'f.senders_to_cp_60m' : 'f.payers_60m';
    return `f.senders_${Wn}m`;
  }
  if (cashout && !outgoing) {
    if (T(/\bagents?\b/)) return pick(`f.agents_${Wn}m`);
    if (largest) return pick(`f.cash_max_${Wn}m`);
    if (total) return 'unknown.fact';
    return pick(`f.cashouts_${Wn}m`, `f.cash_count_${Wn}m`);
  }
  if (card && (W != null || largest)) {
    if (largest) return pick(`f.card_max_${Wn}m`);
    if (total) return 'unknown.fact';
    if (smallQual) return pick(`f.small_card_${Wn}m`);
    return pick(`f.card_cnt_${Wn}m`, `f.card_count_${Wn}m`, `f.card_txn_${Wn}m`, `f.card_${Wn}m`);
  }
  if (bill && W != null) {
    if (total || largest) return 'unknown.fact';
    return pick(`f.bills_${Wn}m`);
  }
  if (outgoing) {
    if (total) return inc && W === 30 ? 'f.out_sum_30m_inc' : pick(`f.out_sum_${Wn}m`);
    if (W == null && mins) return 'f.mins_since_out';
    return pick(`f.out_count_${Wn}m`, `f.out_cnt_${Wn}m`);
  }
  if (transfer && largest) return pick(`f.tr_max_${Wn}m`);
  if (W != null) return 'unknown.fact';

  // event fields
  const E = [
    [/\bmemo\b/, 'event.memo'],
    [/\brail\b|\b(?:npsb|beftn|rtgs)\b|\bsent (?:by|over|via|through)\b/, 'event.rail'],
    [/\bentry mode\b|\bonline\b|\bpoint of sale\b|\bpos\b/, 'event.entry_mode'],
    [/\bmerchant\b.*\bcategor|\bcategor.*\bmerchant\b|\bmerchant type\b|\bmerchant sells\b/, 'event.merchant.category'],
    [/\bmerchant\b.*\bcountr|\bcountr.*\bmerchant\b/, 'event.merchant.country'],
    [/\bmerchant\b/, 'event.merchant.id'],
    [/\bbill(?:er)?\b.*\bcategor|\bbiller\b|\bkind of bill\b|\btype of bill\b/, 'event.biller_category'],
    [/\bsource country\b|\bcountry\b.*\bremittance\b|\bremittance\b.*\bcountr/, 'event.source_country'],
    [/\bsource\b|\bpaid the salary\b/, 'event.source'],
    [/\bagent\b/, 'event.agent_id'],
    [/\b(?:payee|counterparty|recipient)\b.*\bbank\b|\bbank\b.*\b(?:payee|counterparty|recipient)\b/, 'event.counterparty.bank'],
    [/\b(?:payee|counterparty|recipient)\b.*\bname\b|\bname\b.*\b(?:payee|counterparty|recipient)\b/, 'event.counterparty.name'],
    [/\b(?:payee|counterparty|recipient)\b.*\baccount\b|\baccount of the (?:payee|counterparty)\b/, 'event.counterparty.account_id'],
    [/\bfirst[_ ]seen\b/, 'event.counterparty.first_seen'],
    [/\bevent type\b|\bkind of event\b|\b(?:it(?:'s| is)|this is) an? (?:transfer|mfs cash-?out|card payment|bill payment|login|salary credit|incoming remittance|device change|sim swap|password reset|beneficiary add|analyst verdict)/, 'event.type'],
    [/\bcard\b/, 'event.card_id'],
    [/\bdevice before\b|\bold device\b/, 'event.old_device_id'],
    [/\bdevice after\b|\bnew device\b/, 'event.new_device_id'],
    [/\bdevice\b/, 'event.device_id'],
    [/\bsuccess|\bsucceeded\b/, 'event.success'],
    [/\bcustomer(?:'s)?\s+(?:id|identifier)\b/, 'event.customer.id'],
    [/\baccount (?:id|number)\b|\bown account\b/, 'event.account_id'],
    [/\b(?:geo|city|district|place|location)\b/, 'event.geo'],
    [/\bamount\b|\btaka\b/, 'event.amount'],
  ];
  for (const [re, f] of E) if (re.test(s)) return f;
  return 'unknown.fact';
}

const BOOL_FACTS = new Set(['counterparty.is_new', 'txn.geo_is_home', 'counterparty.confirmed_fraud', 'event.success']);
const NEQ_RE = /\b(?:is not equal to|is something other than|does not equal|is different from)\b/;
const EQ_RE = /\b(?:is equal to|equals|is exactly|is|was|has|are|were|had)\s+(.*)$/;
const CMP = [
  ['gte', /(-?\d+)%?(?:\s+[a-z%'-]+){0,2}?\s+or more\b/],
  ['lte', /(-?\d+)%?(?:\s+[a-z%'-]+){0,2}?\s+or less\b/],
  ['gte', /\bat least\s+(-?\d+)/],
  ['lte', /\b(?:no more than|at most)\s+(-?\d+)/],
  ['gt', /\b(?:more than|greater than)\s+(-?\d+)/],
  ['lt', /\bless than\s+(-?\d+)/],
];

function readLiteral(s, ctx) {
  let m;
  if ((m = /\bthe number\s+(-?\d+)/.exec(s))) return Number(m[1]);
  if ((m = /\bthe string\s*⟦s(\d+)⟧/.exec(s))) return ctx.strings[+m[1]];
  if ((m = /⟦s(\d+)⟧/.exec(s))) return ctx.strings[+m[1]];
  if (/\btrue\b/.test(s)) return true;
  if (/\bfalse\b/.test(s)) return false;
  if (/\bnull\b/.test(s)) return null;
  if ((m = /(-?\d+)/.exec(s))) return Number(m[1]);
  return undefined;
}

function enumValue(fact, s) {
  let m;
  switch (fact) {
    case 'event.rail':
      return (m = /\b(npsb|beftn|rtgs|internal)\b/.exec(s)) ? m[1].toUpperCase() : undefined;
    case 'event.entry_mode':
      if (/\bpos\b|point of sale/.test(s)) return 'POS';
      if (/\bonline\b/.test(s)) return 'ONLINE';
      return undefined;
    case 'event.customer.segment':
      return (m = /\b(student|salaried|business|elderly|expat[ _]family|general)\b/.exec(s)) ? m[1].toUpperCase().replace(' ', '_') : undefined;
    case 'event.customer.age_band':
      if ((m = /\b(18-25|26-35|36-45|46-59)\b/.exec(s))) return m[1];
      if (/\b60(?:\+| or more| and (?:above|over)| or older)/.test(s)) return '60+';
      return undefined;
    case 'event.type':
      if (/\bmfs cash-?\s?out/.test(s)) return 'MFS_CASHOUT';
      if (/\bcard payment/.test(s)) return 'CARD_TXN';
      if (/\bbill payment/.test(s)) return 'BILL_PAY';
      if (/\bsalary credit/.test(s)) return 'SALARY_CREDIT';
      if (/\bremittance/.test(s)) return 'REMITTANCE_IN';
      if (/\bdevice change/.test(s)) return 'DEVICE_CHANGE';
      if (/\bsim swap/.test(s)) return 'SIM_SWAP';
      if (/\bpassword reset/.test(s)) return 'PASSWORD_RESET';
      if (/\bbeneficiary add/.test(s)) return 'BENEFICIARY_ADD';
      if (/\banalyst verdict/.test(s)) return 'ANALYST_VERDICT';
      if (/\blogin\b/.test(s)) return 'LOGIN';
      if (/\btransfer\b/.test(s)) return 'TRANSFER';
      return undefined;
    default:
      return undefined;
  }
}

function parseOpValue(s, fact, ctx) {
  let m;
  if ((m = /⟦l(\d+)⟧/.exec(s))) {
    const L = ctx.lists[+m[1]];
    return { op: L.op, value: L.value.slice() };
  }
  if (/\bmissing or null\b|\bis missing\b|\bis null or missing\b/.test(s)) return { op: 'is_missing', value: null };

  const ev = enumValue(fact, s);
  if (ev !== undefined) return { op: NEQ_RE.test(s) ? 'neq' : 'eq', value: ev };

  // numeric comparisons: earliest match wins
  let best = null;
  for (const [op, re] of CMP) {
    const mm = re.exec(s);
    if (mm && (!best || mm.index < best.index)) best = { op, index: mm.index, value: Number(mm[1]) };
  }
  const nm = NEQ_RE.exec(s);
  if (best && (!nm || best.index < nm.index)) return { op: best.op, value: best.value };

  if (BOOL_FACTS.has(fact)) {
    let v = readLiteral(s, ctx);
    if (v === undefined) {
      if (fact === 'counterparty.is_new') v = !(/\bpaid before\b|\bbeen paid\b/.test(s) && !/\bnever\b|\bnot\b|\bhasn't\b|\bhaven't\b/.test(s));
      else if (fact === 'txn.geo_is_home') v = !/\baway\b|\boutside\b|\bnot\b|\bdifferent\b/.test(s);
      else v = true;
    }
    return { op: NEQ_RE.test(s) ? 'neq' : 'eq', value: v };
  }

  if (nm) {
    const v = readLiteral(s.slice(nm.index + nm[0].length), ctx);
    return { op: 'neq', value: v === undefined ? null : v };
  }
  if ((m = EQ_RE.exec(s))) {
    const v = readLiteral(m[1], ctx);
    return { op: 'eq', value: v === undefined ? null : v };
  }
  const v = readLiteral(s, ctx);
  return { op: 'eq', value: v === undefined ? null : v };
}

function parseLeaf(str, ctx) {
  let s = str.toLowerCase().replace(/\s+/g, ' ').trim();
  const hasStr = /⟦s\d+⟧/.test(s);
  let W = null;
  const wm = WIN_RE.exec(s);
  if (wm) {
    W = parseInt(wm[1], 10);
    s = s.replace(wm[0], ' ');
  }
  s = s.replace(/\b(?:before|prior to)\s+(?:this|the current)\s+[a-z-]+/g, ' ');
  const sForInc = s
    .replace(/\bboth ends(?:\s+of\s+the\s+window)?\s+(?:included|inclusive)\b/g, ' ')
    .replace(/\b(?:the\s+)?(?:current|this)\s+(?:event|one)\s+(?:does not|doesn't|is not|isn't)\s+(?:count|included)\b/g, ' ')
    .replace(/\b(?:not|never|without)\s+(?:counting|including)\s+(?:this|the current)\s+(?:event|one)\b/g, ' ');
  const inc = /\b(?:including|counting|also counts?|counts? too|included|inclusive|counts? as well)\b/.test(sForInc);
  const hasListStr = Array.from(s.matchAll(/⟦l(\d+)⟧/g)).some((lm) => ctx.lists[+lm[1]].value.some((v) => typeof v === 'string'));
  const smallQual = SMALL_QUAL.test(s) && /\bcards?\b/.test(s);
  const bigQual = BIG_QUAL.test(s) && /\b(?:transfers?|cash-?\s?outs?)\b/.test(s);
  const fact = detectFact(s, W, inc, hasStr, hasListStr, smallQual, bigQual);
  if (fact === 'f.small_card_10m') s = s.replace(SMALL_QUAL, ' ');
  if (fact === 'f.dev_big_60m') s = s.replace(BIG_QUAL, ' ');
  const { op, value } = parseOpValue(s, fact, ctx);
  return { fact, op, value };
}

// ---------------------------------------------------------------- rule text

function parseRuleText(text) {
  const ctx = { strings: [], lists: [] };
  let s = text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  s = s.replace(/"((?:[^"\\]|\\.)*)"/g, (_, inner) => {
    let v = inner;
    try {
      v = JSON.parse('"' + inner + '"');
    } catch (e) {
      /* keep raw */
    }
    ctx.strings.push(v);
    return ` ⟦s${ctx.strings.length - 1}⟧ `;
  });
  s = s.replace(/\(([^()]*)\)/g, (m, inner) =>
    /\b(?:count|counting|includ)/i.test(inner) && !/transfer|cash-?out|card pay|bill pay|both ends|\b(?:not|doesn't|does not|excluding)\b/i.test(inner)
      ? ' ' + inner.replace(/[,;]/g, ' ') + ' '
      : ' '
  );
  s = s.replace(/\s+/g, ' ').trim();

  const out = extractOutcome(s);
  const rest = protectLists(out.rest, ctx)
    .replace(
      /,\s*(?:and\s+)?\b(both ends(?:\s+of\s+the\s+window)?\s+(?:included|inclusive)|(?:also\s+)?counting\s+(?:this|the\s+current)\s+(?:event|one)|(?:not|never|without)\s+(?:counting|including)\s+(?:this|the\s+current)\s+(?:event|one)|(?:the\s+)?(?:current|this)\s+(?:event|one)\s+(?:also\s+counts(?:\s+if\s+it\s+qualifies)?|does\s+not\s+count|doesn't\s+count))\b\s*,?/gi,
      ' $1 '
    )
    .replace(
      /(\bof an empty list of conditions(?:\s+(?:are|is)\s+met)?)(?:,\s*|\s+)which is (?:always|never) true\b/gi,
      '$1'
    );
  const parts = rest
    .split(/(?<=[.!?])\s+/)
    .map(cleanCond)
    .filter(Boolean)
    .filter((p) => !isGlueSentence(p))
    .map((p) => stripGlue(p.replace(LEAD_RE, '')));

  let when;
  if (parts.length === 0) when = { all: [] };
  else if (parts.length === 1) when = parseCondition(parts[0], ctx);
  else when = { all: parts.map((p) => parseCondition(p, ctx)) };

  return { when, then: { decision: out.decision, reason: out.reason, freeze: out.freeze }, stop: out.stop };
}

const textCache = new Map();
function compileRuleText(text) {
  const key = crypto.createHash('sha256').update(String(text)).digest('hex');
  let c = textCache.get(key);
  if (!c) {
    c = parseRuleText(String(text));
    textCache.set(key, c);
  }
  return c;
}

function collectFacts(node, names, seen) {
  if (node.all || node.any) {
    for (const c of node.all || node.any) collectFacts(c, names, seen);
  } else if (node.not) {
    collectFacts(node.not, names, seen);
  } else if (node.fact && features.isListedFact(node.fact) && !seen.has(node.fact)) {
    seen.add(node.fact);
    names.push(node.fact);
  }
}

/** Compile a JSON ruleset. Only enabled rules are compiled. Throws CompileError on failure. */
function compileRuleset(rs) {
  if (!rs || typeof rs !== 'object' || !Array.isArray(rs.rules)) throw new CompileError('bad ruleset');
  const d = rs.default || {};
  const decision = String(d.decision).toUpperCase();
  if (!DECISIONS.has(decision)) throw new CompileError('bad default');
  const rules = [];
  for (const r of rs.rules) {
    if (!r || r.enabled !== true) continue;
    if (typeof r.id !== 'string' || typeof r.text !== 'string') throw new CompileError('bad rule');
    const c = compileRuleText(r.text);
    rules.push({ id: r.id, priority: Number(r.priority) || 0, when: c.when, then: c.then, stop: c.stop });
  }
  rules.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const names = [];
  const seen = new Set();
  for (const r of rules) collectFacts(r.when, names, seen);
  return { version: rs.version, default: { decision, reason: d.reason || 'NONE' }, rules, factNames: names };
}

function emptyRuleset(def) {
  const d = def && typeof def === 'object' ? def : {};
  const decision = DECISIONS.has(String(d.decision).toUpperCase()) ? String(d.decision).toUpperCase() : 'APPROVE';
  return { version: null, default: { decision, reason: d.reason || 'NONE' }, rules: [], factNames: [] };
}

module.exports = { compileRuleset, compileRuleText, parseRuleText, emptyRuleset, CompileError };