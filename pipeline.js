'use strict';

const features = require('./features');
const ruleCompiler = require('./ruleCompiler');
const { MONEY_IN_TYPES, MONEY_OUT_TYPES } = require('./validator');

const ACK_BODY = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

function evalOperator(factVal, op, ruleVal) {
  const missing = factVal === undefined || factVal === null;
  if (op === 'is_missing') return missing;
  if (missing) return false;

  switch (op) {
    case 'eq':
      return typeof factVal === typeof ruleVal && factVal === ruleVal;
    case 'neq':
      return typeof factVal === typeof ruleVal && factVal !== ruleVal;
    case 'gt':
      return typeof factVal === 'number' && typeof ruleVal === 'number' && factVal > ruleVal;
    case 'gte':
      return typeof factVal === 'number' && typeof ruleVal === 'number' && factVal >= ruleVal;
    case 'lt':
      return typeof factVal === 'number' && typeof ruleVal === 'number' && factVal < ruleVal;
    case 'lte':
      return typeof factVal === 'number' && typeof ruleVal === 'number' && factVal <= ruleVal;
    case 'in':
      if (!Array.isArray(ruleVal)) return false;
      return ruleVal.some((el) => typeof el === typeof factVal && el === factVal);
    case 'not_in':
      if (!Array.isArray(ruleVal)) return false;
      return !ruleVal.some((el) => typeof el === typeof factVal && el === factVal);
    case 'contains_any': {
      if (typeof factVal !== 'string' || !Array.isArray(ruleVal)) return false;
      const hay = factVal.normalize('NFC').toLowerCase();
      return ruleVal.some((el) => typeof el === 'string' && hay.includes(el.normalize('NFC').toLowerCase()));
    }
    default:
      return false;
  }
}

function evalCondition(node, ctx) {
  if (!node) return false;
  if (Array.isArray(node.all)) {
    for (const child of node.all) if (!evalCondition(child, ctx)) return false;
    return true;
  }
  if (Array.isArray(node.any)) {
    for (const child of node.any) if (evalCondition(child, ctx)) return true;
    return false;
  }
  if (node.not) {
    return !evalCondition(node.not, ctx);
  }
  const val = features.computeFact(node.fact, ctx);
  return evalOperator(val, node.op, node.value);
}

function executeEvent(session, event) {
  const t = Date.parse(event.ts);
  const type = event.type;

  // Store every valid processed event by seq for ANALYST_VERDICT lookup
  session.eventsBySeq.set(event.seq, event);

  // 1. Rules updates
  if (type === 'SESSION_START') {
    try {
      session.ruleset = ruleCompiler.compileRuleset(event.config.rules);
      return { status: 200, body: { ...ACK_BODY } };
    } catch (e) {
      session.ruleset = ruleCompiler.emptyRuleset(event.config && event.config.rules && event.config.rules.default);
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
  }

  if (type === 'RULES_UPDATE') {
    try {
      session.ruleset = ruleCompiler.compileRuleset(event.rules);
      return { status: 200, body: { ...ACK_BODY } };
    } catch (e) {
      // Previous ruleset stays in force
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
  }

  // 2. Analyst verdicts
  if (type === 'ANALYST_VERDICT') {
    const refEv = session.eventsBySeq.get(event.ref_seq);
    if (refEv && refEv.type === 'TRANSFER' && event.verdict === 'FRAUD') {
      session.confirmedFraud.add(refEv.counterparty.account_id);
    }
    const hold = session.openHolds.get(event.ref_seq);
    if (hold) {
      session.openHolds.delete(event.ref_seq);
      if (event.verdict === 'FRAUD') {
        const sender = session.accounts.get(hold.account_id);
        if (sender) sender.balance += hold.amount;
      } else if (event.verdict === 'LEGIT') {
        if (hold.rail === 'INTERNAL' && hold.counterparty_id) {
          const recv = session.accounts.get(hold.counterparty_id);
          if (recv) recv.balance += hold.amount;
        }
      }
    }
    session.history.push({ type, t, event });
    return { status: 200, body: { ...ACK_BODY } };
  }

  // 3. Other non-money events
  if (!MONEY_IN_TYPES.has(type) && !MONEY_OUT_TYPES.has(type)) {
    if (type !== 'SESSION_END') {
      session.history.push({ type, t, event });
    }
    return { status: 200, body: { ...ACK_BODY } };
  }

  // 4. Money-in events (Step 1 of pipeline)
  const acct = session.accounts.get(event.account_id);
  if (MONEY_IN_TYPES.has(type)) {
    acct.balance += event.amount;
    session.history.push({ type, t, event });
    return {
      status: 200,
      body: {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: acct.balance,
        explanation: `APPROVE incoming ${type} of ${event.amount} Taka.`,
      },
    };
  }

  // 5. Money-out events (Steps 2-7 of pipeline)
  // Step 2: Frozen account
  if (acct.frozen) {
    session.history.push({ type, t, event });
    return {
      status: 200,
      body: {
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_FROZEN'],
        matched_rules: [],
        actions: [],
        balance_after: acct.balance,
        explanation: `DECLINE due to ACCOUNT_FROZEN on ${acct.account_id}.`,
      },
    };
  }

  // Step 3: Insufficient funds
  if (acct.balance < event.amount) {
    session.history.push({ type, t, event });
    return {
      status: 200,
      body: {
        decision: 'DECLINE',
        reason_codes: ['INSUFFICIENT_FUNDS'],
        matched_rules: [],
        actions: [],
        balance_after: acct.balance,
        explanation: `DECLINE due to INSUFFICIENT_FUNDS (balance ${acct.balance} < ${event.amount}).`,
      },
    };
  }

  // Step 4: Rule engine
  const ctx = { session, event, type, t, acct };
  const factsOut = {};
  for (const fname of session.ruleset.factNames) {
    const val = features.computeFact(fname, ctx);
    factsOut[fname] = val === undefined ? null : val;
  }

  const matchedRules = [];
  const reasonCodes = [];
  let decision = session.ruleset.default.decision;
  let defaultReason = session.ruleset.default.reason || 'NONE';
  let anyMatched = false;
  let freezeRequested = false;

  for (const rule of session.ruleset.rules) {
    if (evalCondition(rule.when, ctx)) {
      anyMatched = true;
      matchedRules.push(rule.id);
      decision = rule.then.decision;
      if (rule.then.reason && rule.then.reason !== 'NONE' && !reasonCodes.includes(rule.then.reason)) {
        reasonCodes.push(rule.then.reason);
      }
      if (rule.then.freeze) freezeRequested = true;
      if (rule.stop) break;
    }
  }

  if (!anyMatched) {
    if (defaultReason && defaultReason !== 'NONE') reasonCodes.push(defaultReason);
  }
  if (reasonCodes.length === 0) reasonCodes.push('NONE');

  // Step 5: Hold capacity (per Dhaka clock hour)
  if (decision === 'HOLD') {
    const hourKey = event.ts.slice(0, 13); // "YYYY-MM-DDTHH" in +06:00
    const used = session.holdsByHour.get(hourKey) || 0;
    if (used >= session.holdCapacityPerHour) {
      decision = 'APPROVE';
      reasonCodes.length = 0;
      reasonCodes.push('HOLD_CAPACITY_EXCEEDED');
    } else {
      session.holdsByHour.set(hourKey, used + 1);
    }
  }

  // Step 6: Freeze action
  const actions = [];
  if (decision === 'DECLINE' && freezeRequested) {
    acct.frozen = true;
    actions.push({ type: 'FREEZE', account_id: acct.account_id });
  }

  // Step 7: Apply money effect, record history, return
  if (decision === 'APPROVE') {
    acct.balance -= event.amount;
    if (type === 'TRANSFER' && event.rail === 'INTERNAL') {
      const recv = session.accounts.get(event.counterparty.account_id);
      if (recv) recv.balance += event.amount;
    }
  } else if (decision === 'HOLD') {
    acct.balance -= event.amount;
    session.openHolds.set(event.seq, {
      seq: event.seq,
      account_id: acct.account_id,
      amount: event.amount,
      rail: event.rail || null,
      counterparty_id: event.counterparty ? event.counterparty.account_id : null,
    });
  }

  session.history.push({ type, t, event });

  const factSummary = Object.entries(factsOut)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(', ');
  const ruleLabel = matchedRules.length ? `by ${matchedRules.join(', ')}` : 'by default';
  const explanation = `${decision} ${ruleLabel} (${reasonCodes.join(', ')}); facts: ${factSummary}.`;

  return {
    status: 200,
    body: {
      decision,
      reason_codes: reasonCodes,
      matched_rules: matchedRules,
      actions,
      balance_after: acct.balance,
      facts: factsOut,
      explanation,
    },
  };
}

module.exports = { executeEvent };