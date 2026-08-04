/**
 * Intent — what an agent is *trying to do*, as opposed to which files it has
 * opened.
 *
 * File overlap catches merge collisions. It does not catch the more expensive
 * failure: two agents independently building the same feature in different
 * files. Ali's agent adds rate limiting in middleware.ts, Bea's adds it in
 * gateway.ts, neither ever touches the other's path, and the duplication is
 * only discovered at review.
 *
 * So a short, derived, capped summary of the task travels with the record —
 * never the raw prompt.
 */

const MAX_INTENT = 120;

/** Words carrying no signal about what is being built. */
const STOP = new Set([
  'a','an','the','and','or','but','if','then','else','for','to','of','in','on','at','by','with','from','into','onto',
  'is','are','was','were','be','been','being','do','does','did','doing','have','has','had','can','could','should',
  'would','will','shall','may','might','must','this','that','these','those','it','its','my','our','your','their',
  'me','we','you','they','i','please','now','also','just','make','let','lets','need','want','like','use','using',
  'add','adding','added','fix','fixing','fixed','update','updating','updated','change','changing','changed',
  'create','creating','created','implement','implementing','implemented','write','writing','wrote','build',
  'building','built','get','set','new','some','all','any','more','very','really','help','code','file','files',
  'function','method','class','test','tests','run','so','out','up','down','over','as','not','no','yes',
]);

/**
 * Reduce a prompt to a short human-readable intent. Code blocks, paths, URLs
 * and quoted strings are removed first — they are the parts most likely to
 * carry something private, and they say little about intent.
 */
export function deriveIntent(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return '';

  let text = prompt
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Za-z]:\\\S+|\/[\w.-]+\/\S+/g, ' ')
    .replace(/["'][^"']{20,}["']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // First sentence or line usually carries the ask; later ones are detail.
  const firstStop = text.search(/[.!?\n]/);
  if (firstStop > 20) text = text.slice(0, firstStop);

  text = text.trim();
  if (!text) return '';
  return text.length > MAX_INTENT ? text.slice(0, MAX_INTENT - 1).trimEnd() + '…' : text;
}

/** Content words, lowercased and lightly stemmed, for comparing two intents. */
export function keywords(text) {
  if (typeof text !== 'string') return [];
  const out = new Set();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    // Crude suffix folding so "limiting"/"limits"/"limiter" agree.
    const stem = raw
      .replace(/(ing|ers|er|ed|es|s)$/, '')
      .replace(/i$/, 'y');
    if (stem.length >= 3) out.add(stem);
  }
  return [...out];
}

/** Jaccard similarity of two intent strings, 0..1. */
export function similarity(a, b) {
  const A = new Set(keywords(a));
  const B = new Set(keywords(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / (A.size + B.size - shared);
}

/** Above this, two agents are probably building the same thing. */
export const OVERLAP_THRESHOLD = 0.34;

/**
 * Peers whose stated intent resembles ours, excluding ones we already know
 * about through a shared file — that collision is reported separately and
 * saying it twice is noise.
 */
export function similarWork(myIntent, peers, { exclude = new Set() } = {}) {
  if (!myIntent) return [];
  const hits = [];
  for (const p of peers) {
    if (exclude.has(p.installId)) continue;
    const score = similarity(myIntent, p.intent || '');
    if (score >= OVERLAP_THRESHOLD) hits.push({ peer: p, score });
  }
  return hits.sort((a, b) => b.score - a.score);
}
