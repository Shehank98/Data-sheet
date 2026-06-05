'use strict';

const { distance } = require('fastest-levenshtein');

/**
 * Common corporate / locale suffix tokens that should NOT distinguish two
 * media-group or channel names from one another. Stripping these to form a
 * "core" key lets us treat e.g. "Power House Limited" and "Power House Ltd"
 * as the same entity.
 */
const SUFFIX_TOKENS = new Set([
  'ltd', 'limited', 'pvt', 'pvtltd', 'private', 'plc', 'inc', 'incorporated',
  'co', 'company', 'corp', 'corporation', 'lanka', 'srilanka', 'sri', 'lk',
  'the', 'of', 'and'
]);

/**
 * Normalize a raw name per the spec: trim, lowercase, strip everything that
 * is not a word char or whitespace, then collapse runs of whitespace.
 */
function normalize(s) {
  return String(s == null ? '' : s)
    .trim()
    .toLowerCase()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(norm) {
  return norm ? norm.split(' ').filter(Boolean) : [];
}

/** Core tokens = normalized tokens with corporate/locale suffix tokens removed. */
function coreTokens(tokens) {
  const core = tokens.filter((t) => !SUFFIX_TOKENS.has(t));
  return core.length ? core : tokens; // never collapse to empty
}

function levSim(a, b) {
  const m = Math.max(a.length, b.length);
  if (m === 0) return 1;
  return 1 - distance(a, b) / m;
}

// Two individual word tokens count as "the same word" if they are exact or a
// near-typo of each other (e.g. "wijeya"/"wijaya", "publications"/"publication").
const TOKEN_SIM = 0.8;
function tokenMatches(a, b) {
  if (a === b) return true;
  // Cheap length guard before the (slightly) costlier distance call.
  if (Math.abs(a.length - b.length) > 3) return false;
  return levSim(a, b) >= TOKEN_SIM;
}

// Fraction of distinctive tokens that align between two names. This is the
// primary merge signal: it ignores shared boilerplate and focuses on whether
// the *identifying* words actually match.
function distinctiveRatio(distA, distB) {
  if (distA.length === 0 && distB.length === 0) return 1;
  if (distA.length === 0 || distB.length === 0) return 0;
  const [small, large] = distA.length <= distB.length ? [distA, distB] : [distB, distA];
  const used = new Array(large.length).fill(false);
  let matched = 0;
  for (const t of small) {
    for (let i = 0; i < large.length; i++) {
      if (!used[i] && tokenMatches(t, large[i])) { used[i] = true; matched++; break; }
    }
  }
  return matched / Math.max(distA.length, distB.length);
}

const MERGE_RATIO = 0.6; // >=60% of distinctive tokens must align (avoids chaining)
const RARE_DF = 4; // a token appearing in <=4 names is treated as a rare brand token

/**
 * Decide whether two pre-processed items belong in the same group.
 * Returns the similarity score that drove the decision (for transparency).
 */
function pairScore(A, B) {
  if (A.norm === B.norm) return 1; // identical after normalization
  if (A.coreStr && A.coreStr === B.coreStr) return 0.97; // differ only by suffix

  // Containment of the *core* (guard against trivial 1-2 char substrings).
  const shorter = A.coreStr.length <= B.coreStr.length ? A.coreStr : B.coreStr;
  if (shorter.length >= 5 && (A.coreStr.includes(B.coreStr) || B.coreStr.includes(A.coreStr))) {
    return 0.9;
  }

  // Distinctive-token alignment — the boilerplate-resistant signal.
  const ratio = distinctiveRatio(A.distinct, B.distinct);
  return ratio;
}

const THRESHOLD = MERGE_RATIO;

/**
 * Suggest groups for a list of raw names using suffix-aware, boilerplate-
 * resistant fuzzy similarity + union-find transitive clustering.
 *
 * @param {string[]} names  raw names (deduped internally)
 * @returns {{groups: Array<{canonical:string, members:string[]}>, ungrouped:string[]}}
 */
function suggestGroups(names) {
  const unique = Array.from(new Set((names || []).map((n) => (n == null ? '' : String(n)))))
    .filter((n) => n.length > 0);

  const items = unique.map((raw) => {
    const norm = normalize(raw);
    const tokens = tokenize(norm);
    const core = coreTokens(tokens);
    return { raw, norm, tokens, core, coreStr: core.join(' '), distinct: null };
  });

  // Document frequency over core tokens → identify boilerplate words shared by
  // many names ("media", "newspapers", "channel"…). Distinctive tokens are the
  // ones that actually identify an entity.
  const N = items.length;
  const df = new Map();
  for (const it of items) {
    for (const t of new Set(it.core)) df.set(t, (df.get(t) || 0) + 1);
  }
  // Aggressive boilerplate stripping: words shared by many names (e.g. "media",
  // "newspapers", "broadcasting", "tv", "channel") carry no identifying signal,
  // so we treat them as common and key grouping on the rarer brand tokens.
  const commonCut = Math.max(4, Math.ceil(N * 0.035)); // appears in >=3.5% (min 4)
  // A rare token that is merely a typo/truncation of a MORE FREQUENT token
  // ("digita" ~ "digital") must NOT count as a brand token, or it would bridge
  // unrelated brands ("Sirasa TV Digita" + "Hiru TV Digita").
  const allTokens = [...df.keys()];
  const goodRare = new Set();
  for (const t of allTokens) {
    const d = df.get(t) || 0;
    if (t.length < 5 || d > RARE_DF) continue;
    const isTypoOfMoreFrequent = allTokens.some(
      (t2) => t2 !== t && (df.get(t2) || 0) > d && tokenMatches(t, t2)
    );
    if (!isTypoOfMoreFrequent) goodRare.add(t);
  }

  for (const it of items) {
    const distinct = it.core.filter((t) => (df.get(t) || 0) < commonCut);
    it.distinct = distinct.length ? distinct : it.core; // fallback if all common
    // Rare, substantial brand tokens (appear in very few names). Sharing one of
    // these is strong evidence two names are the same brand, and because the
    // token is rare it cannot bridge unrelated clusters.
    it.rare = new Set(it.distinct.filter((t) => goodRare.has(t)));
  }

  // Union-find with transitive clustering.
  const parent = Array.from({ length: N }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };

  const sharesRare = (a, b) => {
    if (a.rare.size === 0 || b.rare.size === 0) return false;
    for (const t of a.rare) if (b.rare.has(t)) return true;
    return false;
  };

  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      if (pairScore(items[i], items[j]) >= THRESHOLD || sharesRare(items[i], items[j])) {
        union(i, j);
      }
    }
  }

  const clusters = new Map();
  for (let i = 0; i < N; i++) {
    const root = find(i);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(items[i].raw);
  }

  const groups = [];
  const ungrouped = [];
  for (const members of clusters.values()) {
    if (members.length >= 2) {
      // Longest name first = default canonical (usually the most complete).
      members.sort((a, b) => b.length - a.length || a.localeCompare(b));
      groups.push({ canonical: members[0], members });
    } else {
      ungrouped.push(members[0]);
    }
  }

  groups.sort((a, b) => b.members.length - a.members.length || a.canonical.localeCompare(b.canonical));
  ungrouped.sort((a, b) => a.localeCompare(b));

  return { groups, ungrouped };
}

module.exports = { suggestGroups, normalize, pairScore, THRESHOLD };
