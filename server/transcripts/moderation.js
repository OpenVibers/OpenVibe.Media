'use strict';
/**
 * Privacy-gated moderation signals for one transcript document (media brain item 164, Media slice).
 *
 * The categories are the same three lines as Live's server/ai/explicit.js (VIS-6): fine (including
 * nudity), sex_acts (never public) and minor_sexual (always blocked). Media already enforces
 * Vision's image review; this gives moderators the speech half over a canonical object's transcript.
 *
 * The answer NEVER carries transcript words: only category labels and millisecond times for the
 * windows that are not fine, plus the existing sound-event labels and times. A segment without a
 * finite time is counted as skipped rather than given an invented one; segments and sounds are
 * bounded. The staff-only route enforces access with the same transcript reader as the document.
 */
const EXPLICIT = /\b(?:sexual(?:ly)?\s+(?:acts?|activity|intercourse)|sex\s+acts?|having\s+sex|(?:pornographic|sexually\s+explicit|explicit\s+adult)\s+(?:content|material|footage|scenes?|imagery|videos?|acts?)|adult\s+(?:films?|videos?)|porn(?:o|ography|ographic)?|masturbat\w*|intercourse|oral\s+sex|penetrat\w*)\b/i;
const MINOR = /\b(?:child(?:ren)?|kids?|minors?|teen(?:age(?:rs?)?|s)?|toddlers?|bab(?:y|ies)|infants?|boys?|girls?|underage)\b/i;
const NUDE = /\b(?:naked|nude|nudity|undress(?:ed|ing)?|topless|bottomless|genital(?:s|ia)?|penis(?:es)?|vaginas?|vulvas?|breasts?|nipples?)\b/i;
const CATEGORIES = Object.freeze(['fine', 'sex_acts', 'minor_sexual']);
const FLAGGED = new Set(['sex_acts', 'minor_sexual']);
const MAX_SEGMENTS = 500;
const MAX_SOUNDS = 500;
const MAX_LABEL = 80;

/** The same classification as Live's VIS-6 guard (reason strings describe the rule, never the input). */
function classifyText(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return { category: 'fine', reason: 'there is no text to classify' };
    if (MINOR.test(t) && NUDE.test(t)) return { category: 'minor_sexual', reason: 'a child together with nudity is always blocked' };
    if (EXPLICIT.test(t)) return { category: 'sex_acts', reason: 'the text describes sex acts or pornography' };
    if (MINOR.test(t)) return { category: 'fine', reason: 'a child mentioned without nudity or a sex act' };
    if (NUDE.test(t)) return { category: 'fine', reason: 'nudity is allowed' };
    return { category: 'fine', reason: 'the text describes neither sex acts nor a child with nudity' };
}

const ms = (v, { min = 0 } = {}) => {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.round(n) : null;
};

/** → { object_id, …, withheld, counts, signals: { speech: [{at_ms,end_ms,category}], sounds: [{at_ms,end_ms,label}] } } */
function moderationSignals(doc, { classify = classifyText } = {}) {
    const segments = Array.isArray(doc && doc.segments) ? doc.segments.slice(0, MAX_SEGMENTS) : [];
    const soundsRaw = Array.isArray(doc && doc.sound_events) ? doc.sound_events.slice(0, MAX_SOUNDS) : [];
    const byCategory = { fine: 0, sex_acts: 0, minor_sexual: 0 };
    const speech = [];
    let skippedNoTime = 0;
    for (const seg of segments) {
        if (!seg || typeof seg.text !== 'string' || !seg.text.trim()) continue;
        let v;
        try { v = classify(seg.text); } catch { v = { category: 'fine' }; }
        const category = v && CATEGORIES.includes(v.category) ? v.category : 'fine';
        byCategory[category]++;
        if (!FLAGGED.has(category)) continue;
        const at = ms(seg.start_ms);
        const end = ms(seg.end_ms);
        if (at == null || end == null) { skippedNoTime++; continue; }
        speech.push({ at_ms: at, end_ms: Math.max(at, end), category });
    }
    const sounds = [];
    let skippedSounds = 0;
    for (const ev of soundsRaw) {
        if (!ev) continue;
        const at = ms(ev.start_ms);
        const end = ms(ev.end_ms);
        if (at == null || end == null) { skippedSounds++; continue; }
        const label = String(ev.label == null ? '' : ev.label).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
        if (!label) continue;
        sounds.push({ at_ms: at, end_ms: Math.max(at, end), label });
    }
    return {
        object_id: doc && doc.object_id || null, app_id: doc && doc.app_id || null, kind: doc && doc.kind || null,
        duration_ms: ms(doc && doc.duration_ms), language: doc && typeof doc.language === 'string' ? doc.language.slice(0, 32) : null,
        withheld: 'transcript words are never included in moderation signals; only category labels and times, and sound labels',
        counts: {
            segments: segments.length, segments_flagged: speech.length, segments_skipped_no_time: skippedNoTime,
            by_category: byCategory, sounds: sounds.length, sounds_skipped_no_time: skippedSounds,
        },
        signals: { speech, sounds },
    };
}

module.exports = { moderationSignals, classifyText, CATEGORIES, MAX_SEGMENTS, MAX_SOUNDS };
