'use strict';

const fs = require('fs');
const assert = require('assert');
const { handleEvent } = require('./sessionStore');

async function run() {
  const data = JSON.parse(fs.readFileSync('./Night_Watch_Night_0.json', 'utf8'));
  const deliveries = data.deliveries;

  let i = 0;
  let passed = 0;

  while (i < deliveries.length) {
    const d = deliveries[i];

    // Group contiguous 'ooo' wave deliveries and fire concurrently with a 15ms stagger
    if (d.wave === 'ooo') {
      const waveItems = [];
      while (i < deliveries.length && deliveries[i].wave === 'ooo' && deliveries[i].block === d.block) {
        waveItems.push(deliveries[i]);
        i++;
      }
      const promises = waveItems.map(
        (item, idx) =>
          new Promise((resolve) =>
            setTimeout(() => resolve(handleEvent(item.event).then((res) => ({ item, res }))), idx * 15)
          )
      );
      const results = await Promise.all(promises);
      for (const { item, res } of results) {
        assert.strictEqual(res.status, item.status, `seq ${item.event.seq} status mismatch`);
        assert.deepStrictEqual(res.body, item.body, `seq ${item.event.seq} body mismatch`);
        passed++;
        console.log(`PASS seq=${item.event.seq} (${item.event.type}) -> ${res.status} ${res.body.decision}`);
      }
    } else {
      const res = await handleEvent(d.event);
      assert.strictEqual(res.status, d.status, `seq ${d.event.seq} status mismatch`);
      assert.deepStrictEqual(res.body, d.body, `seq ${d.event.seq} body mismatch`);
      passed++;
      console.log(`PASS seq=${d.event.seq} (${d.event.type}) -> ${res.status} ${res.body.decision}`);
      i++;
    }
  }

  console.log(`\nAll ${passed}/${deliveries.length} deliveries matched Night_Watch_Night_0.json.`);
  process.exit(0);
}

run().catch((err) => {
  console.error('\nTEST FAILED:', err.message);
  if (err.actual && err.expected) {
    console.error('Expected:', JSON.stringify(err.expected, null, 2));
    console.error('Actual:  ', JSON.stringify(err.actual, null, 2));
  }
  process.exit(1);
});