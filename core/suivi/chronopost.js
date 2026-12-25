// core/suivi/chronopost.js
// Étapes de livraison Chronopost en français, pour la page « Suivre ma commande ».
// Chronopost envoie ses étapes en anglais au widget 17TRACK ; son propre service de suivi public (le même que
// sa page de suivi, sans compte ni clé) les donne en français. Testé le 25/12/2026 sur XR769584265TS :
// « Colis en cours de préparation chez l'expéditeur », « Tri effectué dans l'agence de départ »,
// « Colis en cours d'acheminement », avec le point relais.
// En cas de panne ou de réponse vide : null, et la page garde le widget 17TRACK (en anglais) comme avant.

const URL_SUIVI = 'https://ws.chronopost.fr/tracking-cxf/TrackingServiceWS/trackSkybillV2';
const http = { fetch: (...args) => fetch(...args) };   // remplaçable dans les tests
const cache = new Map();
const TTL = 10 * 60 * 1000;
const MAX = 500;

const ENTITES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(c) ? String.fromCodePoint(c) : m;
  }
  return ENTITES[e.toLowerCase()] ?? m;
}).replace(/\s+/g, ' ').trim();
const balises = (xml, nom) => [...String(xml).matchAll(new RegExp(`<${nom}>([\\s\\S]*?)</${nom}>`, 'g'))].map((m) => m[1]);
const balise = (xml, nom) => decode(balises(xml, nom)[0]);
// « AULNAY SOUS BOIS CHRONOPOST » → « Aulnay Sous Bois »
const ville = (bureau) => bureau.replace(/\s*chronopost\s*$/i, '').toLowerCase()
  .replace(/(^|[\s'-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());

/** Lit la réponse du service Chronopost (calcul pur). @returns {{ etapes, point } | null} */
function lireEtapes(xml) {
  if (balise(xml, 'errorCode') !== '0') return null;
  let point = '';
  const etapes = balises(xml, 'events').map((ev) => {
    const infos = {};
    for (const i of balises(ev, 'infoCompList')) infos[balise(i, 'name')] = balise(i, 'value');
    if (infos['Point de livraison']) point = infos['Point de livraison'];
    const bureau = balise(ev, 'officeLabel');
    const lieu = bureau && !/web ?services/i.test(bureau) ? ville(bureau) : '';
    const cp = balise(ev, 'zipCode');
    const libelle = balise(ev, 'eventLabel');
    const commentaire = infos.Commentaire && infos.Commentaire !== libelle ? infos.Commentaire : '';
    return { date: balise(ev, 'eventDate'), libelle, lieu: lieu && cp ? `${lieu} (${cp})` : lieu, detail: commentaire };
  }).filter((e) => e.libelle && !Number.isNaN(Date.parse(e.date)));
  etapes.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));   // la plus récente d'abord
  return { etapes, point: point.replace(/\s*-\s*FR$/i, '') };
}

/** Étapes en français d'un colis Chronopost (cache 10 min). null si indisponible. */
async function etapesChronopost(numero) {
  const vu = cache.get(numero);
  if (vu && Date.now() - vu.at < TTL) return vu.data;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await http.fetch(`${URL_SUIVI}?language=fr_FR&skybillNumber=${encodeURIComponent(numero)}`, { signal: ctrl.signal });
    if (!r.ok) return null;
    const data = lireEtapes(await r.text());
    if (!data || !data.etapes.length) return null;
    cache.set(numero, { at: Date.now(), data });
    if (cache.size > MAX) cache.delete(cache.keys().next().value);
    return data;
  } catch (e) {
    console.error('[suivi] chronopost', numero, e.message);
    return null;
  } finally { clearTimeout(timer); }
}

module.exports = { etapesChronopost, lireEtapes, _http: http, _cache: cache };
