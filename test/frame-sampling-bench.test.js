'use strict';
const assert = require('node:assert/strict');
const { POLICIES, pixels, differenceHash, visuallySame, plan, fixtures, metrics, spriteBatches, codecSizes } = require('../scripts/frame-sampling-bench');

const fixed = POLICIES[0], tuned = POLICIES[1], strict = POLICIES[2];
const t = (n) => n * 1000;

(async () => {
    const [quiet, visual, traffic] = fixtures(1);
    const quietPicks = plan(quiet.rows, tuned);
    assert.deepEqual(quietPicks.map((p) => p.at), [0, 5, 10, 25, 55, 85].map(t));
    assert.equal(plan(quiet.rows, fixed).length, 19);
    assert.equal(metrics(quiet.rows, quietPicks, []).uniqueStills, 1);
    assert.equal(metrics(quiet.rows, quietPicks, []).reusedStills, 5);
    assert.equal(metrics(quiet.rows, quietPicks, []).worstCoveredDelayMs, null);

    const plain = pixels(), almost = pixels({ background: [24, 37, 48] }), recolored = pixels({ background: [139, 55, 28] });
    assert.equal(differenceHash(plain), differenceHash(recolored), 'the gradient hash alone would miss this color change');
    assert.ok(visuallySame(plain, almost), 'small global brightness noise does not create another encoded still');
    assert.ok(!visuallySame(plain, recolored), 'a large color change must not reuse the plain still');
    assert.ok(!visuallySame(plain, pixels({ marker: true })), 'a small area with a large visual change must not disappear');

    const visualPicks = plan(visual.rows, tuned);
    assert.ok(visualPicks.some((p) => p.intervalMs === 1000 && p.reasons.includes('scene')));
    assert.ok(visualPicks.every((p, i) => !i || p.at - visualPicks[i - 1].at >= 1000), 'never more than one requested still a second');
    assert.equal(metrics(visual.rows, visualPicks, visual.moments).missedWithin4s, 0);
    assert.equal(metrics(visual.rows, [{ at: t(20), pixelsAt: t(0) }], [{ at: t(17), kind: 'visual' }]).missedWithin4s, 1,
        'a duplicate tied to older pixels cannot falsely count as seeing a new scene');
    const activityPicks = plan(traffic.rows, tuned);
    for (const [at, reason] of [[33, 'chat'], [47, 'audio'], [61, 'viewers']]) {
        const hit = activityPicks.find((p) => p.at === t(at));
        assert.ok(hit?.reasons.includes(reason), reason + ' independently wakes sampling');
    }
    const strictActivity = plan(traffic.rows, strict);
    assert.ok(strictActivity.length < activityPicks.length, 'stricter threshold lowers event-tail resampling in this fixture');
    assert.equal(metrics(traffic.rows, strictActivity, traffic.moments).worstCoveredDelayMs,
        metrics(traffic.rows, activityPicks, traffic.moments).worstCoveredDelayMs, 'that reduction preserves this fixture’s event coverage');

    const gop = fixtures(4)[2];
    const gopPicks = plan(gop.rows, tuned);
    assert.ok(gopPicks.every((p) => p.at % t(4) === 0), 'a faster policy does not invent missing keyframes');
    assert.ok(metrics(gop.rows, gopPicks, gop.moments).missedWithin4s < metrics(gop.rows, plan(gop.rows, fixed), gop.moments).missedWithin4s);

    const epoch = plan([
        { at: 0, eligible: true, image: plain, epoch: 0 },
        { at: 1000, eligible: true, image: plain, epoch: 1 },
    ], tuned);
    assert.deepEqual(epoch.map((p) => p.pixelsAt), [0, 1000], 'a new epoch never reuses pixels from the earlier source');
    assert.throws(() => plan([quiet.rows[1], quiet.rows[0]], tuned), /strictly ordered/);
    assert.equal(spriteBatches(epoch).length, 0, 'partial batches are not sheets');
    const batch = (at, e = 0) => ({ at: t(at), epoch: e });
    assert.deepEqual(spriteBatches([batch(0), batch(8), batch(16), batch(24), batch(32), batch(40),
        batch(55, 1), batch(70, 1), batch(85, 1), batch(100, 1)]).map((s) => s.map((p) => p.at)), [[0, 8, 16, 24].map(t)],
    'incomplete, expired and cross-epoch groups cannot form a sheet');

    const rendered = await codecSizes(visualPicks.slice(0, 4));
    const uniqueBytes = await codecSizes([quietPicks[0]]);
    const repeated = await codecSizes(quietPicks.slice(0, 4));
    assert.ok(rendered.stillBytes > 0 && rendered.spriteBytes > 0 && rendered.sheets === 1, 'actual four-tile WebP sheet');
    assert.equal(repeated.stillBytes, uniqueBytes.stillBytes, 'the codec only encodes each proposed still once');
    assert.equal(repeated.sheets, 1, 'the repeated pixels retain all four time positions in the sheet');
    assert.ok(repeated.spriteBytes > 0);
    console.log('frame-sampling-bench: static, visual, three activity signals, IDR bounds, per-epoch reuse and real WebP sheets passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
