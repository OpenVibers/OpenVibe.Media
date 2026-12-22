'use strict';
const assert = require('node:assert/strict');
const { POLICIES, BADGE, pixels, shows, differenceHash, visuallySame, plan, fixtures, metrics, spriteBatches, codecSizes } = require('../scripts/frame-sampling-bench');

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
    assert.equal(metrics(visual.rows, [{ at: t(20), epoch: 0, pixelsAt: t(0), image: visual.rows[20].image }], [visual.moments[0]]).missedWithin4s, 1,
        'a duplicate tied to older pixels cannot falsely count as seeing a new scene');

    // The small mark is the only change at its moment: 8×5 pixels, nothing else in the frame.
    const [before, after] = [visual.rows[40].image, visual.rows[41].image];
    const changed = [];
    for (let i = 0; i < before.length; i += 3) if (before.compare(after, i, i + 3, i, i + 3)) changed.push(i / 3);
    assert.equal(changed.length, BADGE.width * BADGE.height, 'only the mark changes at 41s, not the background');
    assert.ok(changed.every((n) => n % 64 >= BADGE.x && n % 64 < BADGE.x + BADGE.width && Math.floor(n / 64) < BADGE.y + BADGE.height));
    const mark = visual.moments.find((m) => m.at === t(41));
    assert.ok(shows(after, mark.look) && !shows(before, mark.look));
    assert.ok(visual.moments.every((m) => shows(visual.rows[m.at / 1000].image, m.look) && !shows(visual.rows[m.at / 1000 - 1].image, m.look)),
        'each visual label is true from its own moment and not just before it');

    // Coverage counts only a still that shows the mark, from its source, inside the window.
    const replay = (at, image, extra = {}) => ({ at: t(at), epoch: 0, pixelsAt: t(at), image, ...extra });
    const reach = (picks) => metrics(visual.rows, picks, [mark]).coveredWithin4s;
    assert.equal(reach([replay(41, before)]), 0, 'an exact-time replay that never captured the mark does not cover it');
    assert.equal(reach([replay(41, after)]), 1, 'the same replay with the mark in its pixels does (control)');
    assert.equal(reach([replay(41, after, { epoch: 1 })]), 0, 'the mark from another source does not count');
    assert.equal(reach([replay(46, after)]), 0, 'a still later than the window does not count');
    assert.equal(reach([replay(43, after, { pixelsAt: t(40) })]), 0, 'pixels from before the moment do not count');
    assert.equal(reach([{ at: t(41), epoch: 0, pixelsAt: t(41) }]), 0, 'a pick without pixels does not count');
    assert.throws(() => metrics(visual.rows, [], [{ at: t(41), kind: 'visual' }]), /source epoch/);

    // What the policy reaches is judged on the pixels it would encode; the mark alone does not wake sampling.
    const markPick = visualPicks.find((p) => p.at === t(41));
    assert.ok(markPick && shows(markPick.image, mark.look) && !markPick.reasons.includes('scene'),
        'the 0.40 candidate reaches the mark by cadence, not by its activity score');
    assert.ok(quietPicks.every((p) => p.image === quietPicks.find((q) => q.at === p.pixelsAt).image), 'a reused pick carries the reused pixels');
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
