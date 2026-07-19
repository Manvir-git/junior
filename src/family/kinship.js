// Punjabi/Hindi kinship glossary — what relation WORDS mean, so Junior can translate any
// relation to English ("fufar = dad's sister's husband") and reason about family sides.
// GENERIC knowledge only: house-specific meanings (e.g. a home where "Bebe Ji" is mum, not
// grandmother) live in the confirmed relationships store, which always overrides this table.
//
// side: 'paternal' | 'maternal' | 'in-law' | 'sibling' | 'direct' | 'grandchild'
// byMarriage: related through a marriage, not by blood.

export const KINSHIP_TERMS = [
  { terms: ['pita ji', 'papa', 'dad', 'father'],        label: 'father',        english: 'father',                                side: 'direct',   byMarriage: false },
  { terms: ['mata ji', 'mummy', 'mum', 'mom', 'bibi'],  label: 'mother',        english: 'mother',                                side: 'direct',   byMarriage: false },
  { terms: ['bebe', 'bebe ji'],                         label: 'mother/grandmother', english: 'elder mother-figure — mother in many Punjabi homes, paternal grandmother in others (the confirmed family record settles which)', side: 'direct', byMarriage: false },
  { terms: ['dada', 'dada ji'],                         label: 'grandfather',   english: "father's father (paternal grandfather)", side: 'paternal', byMarriage: false },
  { terms: ['dadi', 'dadi ji'],                         label: 'grandmother',   english: "father's mother (paternal grandmother)", side: 'paternal', byMarriage: false },
  { terms: ['nana', 'nana ji'],                         label: 'grandfather',   english: "mother's father (maternal grandfather)", side: 'maternal', byMarriage: false },
  { terms: ['nani', 'nani ji'],                         label: 'grandmother',   english: "mother's mother (maternal grandmother)", side: 'maternal', byMarriage: false },
  { terms: ['mama', 'mama ji', 'mamu'],                 label: 'uncle',         english: "mother's brother",                       side: 'maternal', byMarriage: false },
  { terms: ['mami', 'mami ji'],                         label: 'aunt',          english: "mother's brother's wife",                side: 'maternal', byMarriage: true },
  { terms: ['massi', 'masi', 'maasi'],                  label: 'aunt',          english: "mother's sister",                        side: 'maternal', byMarriage: false },
  { terms: ['masar', 'massar', 'mausa'],                label: 'uncle',         english: "mother's sister's husband",              side: 'maternal', byMarriage: true },
  { terms: ['bhua', 'phua', 'bua', 'bhuya'],            label: 'aunt',          english: "father's sister",                        side: 'paternal', byMarriage: false },
  { terms: ['fufar', 'phupha', 'fufad', 'phuphar'],     label: 'uncle',         english: "father's sister's husband (bhua's husband)", side: 'paternal', byMarriage: true },
  { terms: ['chacha', 'chachu', 'chacha ji'],           label: 'uncle',         english: "father's younger brother",               side: 'paternal', byMarriage: false },
  { terms: ['chachi', 'chachi ji'],                     label: 'aunt',          english: "father's younger brother's wife",        side: 'paternal', byMarriage: true },
  { terms: ['taya', 'taya ji', 'tauji'],                label: 'uncle',         english: "father's elder brother",                 side: 'paternal', byMarriage: false },
  { terms: ['tayi', 'tayi ji', 'taiji'],                label: 'aunt',          english: "father's elder brother's wife",          side: 'paternal', byMarriage: true },
  { terms: ['bhabi', 'bhabhi', 'bharjai'],              label: 'sister-in-law', english: "brother's wife",                         side: 'in-law',   byMarriage: true },
  { terms: ['jija', 'jiju', 'jija ji'],                 label: 'brother-in-law', english: "sister's husband",                      side: 'in-law',   byMarriage: true },
  { terms: ['sala', 'saala'],                           label: 'brother-in-law', english: "wife's brother",                        side: 'in-law',   byMarriage: true },
  { terms: ['sali', 'saali'],                           label: 'sister-in-law', english: "wife's sister",                          side: 'in-law',   byMarriage: true },
  { terms: ['devar'],                                   label: 'brother-in-law', english: "husband's younger brother",             side: 'in-law',   byMarriage: true },
  { terms: ['jeth'],                                    label: 'brother-in-law', english: "husband's elder brother",               side: 'in-law',   byMarriage: true },
  { terms: ['nanad'],                                   label: 'sister-in-law', english: "husband's sister",                       side: 'in-law',   byMarriage: true },
  { terms: ['saas', 'sass'],                            label: 'mother-in-law', english: "spouse's mother",                        side: 'in-law',   byMarriage: true },
  { terms: ['sohra', 'sasur'],                          label: 'father-in-law', english: "spouse's father",                        side: 'in-law',   byMarriage: true },
  { terms: ['didi', 'bhen ji', 'behen'],                label: 'sister',        english: 'elder sister',                           side: 'sibling',  byMarriage: false },
  { terms: ['veer', 'veer ji', 'bhaji', 'paji', 'bhai'], label: 'brother',      english: 'elder brother (also used for close male friends — never assume family from this word alone)', side: 'sibling', byMarriage: false },
  { terms: ['bhanja'],                                  label: 'nephew',        english: "sister's son",                           side: 'sibling',  byMarriage: false },
  { terms: ['bhanji'],                                  label: 'niece',         english: "sister's daughter",                      side: 'sibling',  byMarriage: false },
  { terms: ['bhatija'],                                 label: 'nephew',        english: "brother's son",                          side: 'sibling',  byMarriage: false },
  { terms: ['bhatiji'],                                 label: 'niece',         english: "brother's daughter",                     side: 'sibling',  byMarriage: false },
  { terms: ['pota'],                                    label: 'grandson',      english: "son's son",                              side: 'grandchild', byMarriage: false },
  { terms: ['poti'],                                    label: 'granddaughter', english: "son's daughter",                         side: 'grandchild', byMarriage: false },
  { terms: ['dohta'],                                   label: 'grandson',      english: "daughter's son",                         side: 'grandchild', byMarriage: false },
  { terms: ['dohti'],                                   label: 'granddaughter', english: "daughter's daughter",                    side: 'grandchild', byMarriage: false },
  { terms: ['puttar', 'beta'],                          label: 'son/child',     english: 'son (also an affectionate address for any child)', side: 'direct', byMarriage: false },
  { terms: ['dhee', 'beti'],                            label: 'daughter',      english: 'daughter',                               side: 'direct',   byMarriage: false },
]

/** Look up one kinship word ("fufar", "Massi", "bhua ji") → its meaning, or null. */
export function explainKinship(word) {
  const w = String(word).toLowerCase().replace(/\s*ji$/, '').trim()
  for (const t of KINSHIP_TERMS) {
    if (t.terms.some(x => x === w || x.replace(/\s*ji$/, '') === w)) return t
  }
  return null
}

/** Annotate a display name that CONTAINS a kinship term: "fufar ji Mahlpur" →
 *  "father's sister's husband". Returns null when no term is present. */
export function kinshipInName(name) {
  const words = String(name).toLowerCase().split(/[^a-z]+/).filter(Boolean)
  for (let i = 0; i < words.length; i++) {
    const two = words.slice(i, i + 2).join(' ')
    const hit = explainKinship(two) || explainKinship(words[i])
    if (hit) return hit
  }
  return null
}

/** One compact, STATIC prompt line so the model can translate relation words on demand.
 *  Static text = KV-cache friendly (never changes between calls). */
export function kinshipGlossaryLine() {
  const core = KINSHIP_TERMS
    .filter(t => !['direct', 'grandchild'].includes(t.side))
    .map(t => `${t.terms[0]}=${t.english}`)
  return `Kinship words (Punjabi→English; the confirmed family record overrides): ${core.join('; ')}.`
}
