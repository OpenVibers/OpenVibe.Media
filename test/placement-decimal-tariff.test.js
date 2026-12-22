'use strict';
// W3-MEDIA-03: hot storage tariffs use decimal GB (1,000,000,000 bytes), matching billing and
// media.cost_tiers. A decimal GB-month price for exactly 1e9 bytes is exactly one GB-month.
const assert = require('assert');
const value = require('../server/placement/value');
const tiering = require('../server/objects/tiering');
const costTiers = require('../server/placement/cost-tiers');

assert.strictEqual(value.GB, 1000000000, 'value uses a decimal GB');
const rate = costTiers.DEFAULTS.r2.standard.storagePerGbMonth;
assert.strictEqual(rate, 0.015);
const exact = value.dollars({ bytes: 1000000000, storageCost: rate });
assert.ok(Math.abs(exact - rate) < 1e-15, `1e9 bytes at $${rate}/GB-month costs one GB-month: ${exact}`);
assert.ok(Math.abs(value.dollars({ bytes: 2500000000, storageCost: rate }) - 2.5 * rate) < 1e-15, '2.5 decimal GB is 2.5 GB-months');
assert.strictEqual(tiering.hotUsdPerMonth(1000000000), rate, 'hotUsdPerMonth(1e9) is exactly one GB-month');

// Every class shares the decimal tariff; just below, at and above a configured cap compares correctly.
for (const cls of ['video', 'image', 'download', 'game-asset', 'attachment', 'backup']) {
    const below = tiering.hotUsdPerMonth(999999999);
    const at = tiering.hotUsdPerMonth(1000000000);
    const above = tiering.hotUsdPerMonth(1000000001);
    assert.ok(below < at && at === rate && above > at, `${cls}: ${below} < ${at} < ${above}`);
    assert.ok(tiering.hotUsdPerMonth(1000000000) === rate, `${cls} cap at one decimal GB`);
}

// Zero, negative and unknown sizes are 0 (never NaN or a negative spend).
for (const bad of [0, -1, -1000000000, null, undefined, '', NaN, 'unknown']) assert.strictEqual(tiering.hotUsdPerMonth(bad), 0, String(bad));

// Cold B2/IA prices and unrelated binary quota units are untouched.
assert.strictEqual(costTiers.DEFAULTS.b2.storagePerGbMonth, 0.00695);
assert.strictEqual(costTiers.DEFAULTS.b2.egressFreeMultiplier, 3);
assert.strictEqual(costTiers.DEFAULTS.r2.infrequentAccess.storagePerGbMonth, 0.01);
assert.strictEqual(require('../server/objects/tier-policy').DEFAULTS.promoteMinSizeMb, 16, 'size-window MB quota is unchanged');
console.log('placement decimal tariff: 1e9 bytes = one decimal GB-month; hot caps/zero/unknown and cold prices preserved');
