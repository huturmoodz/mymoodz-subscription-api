// « Suivre ma commande » depuis MyLink : commandes « MM# », numéros Chronopost et GOFO, étapes Chronopost en
// français. Shopify et Chronopost sont simulés (aucun réseau). Données réelles du 25/12/2026.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const shopify = require('../core/kits/shopify');
const { transporteurDe } = require('../core/suivi/transporteurs');
const chronopost = require('../core/suivi/chronopost');
const suivi = require('../core/suivi/suiviApi');

// Réponse réelle du service Chronopost pour XR769584265TS (apostrophes encodées comme dans le XML)
const XML = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>
<ns2:trackSkybillV2Response xmlns:ns2="http://cxf.tracking.soap.chronopost.fr/"><return><errorCode>0</errorCode>
<listEventInfoComp>
<events><code>DC </code><eventDate>2026-12-24T00:00:00+01:00</eventDate><eventLabel>Colis en cours de préparation chez l&apos;expéditeur</eventLabel>
<highPriority>false</highPriority><NPC> </NPC><officeLabel>Web Services</officeLabel><zipCode> </zipCode>
<infoCompList><name>Eligible à la livraison le</name><value>Samedi</value></infoCompList>
<infoCompList><name>Numéro partenaire</name><value>GEO/XR7695842656134</value></infoCompList>
<infoCompList><name>Point de livraison</name><value>CARREFOUR - LIEU DIT ROC RUE ADOLPHE BACH - 12200 - VILLEFRANCHE DE ROUERGUE - FR</value></infoCompList></events>
<events><code>EC </code><eventDate>2026-12-24T14:50:10+01:00</eventDate><eventLabel>Tri effectué dans l&apos;agence de départ</eventLabel>
<highPriority>true</highPriority><NPC>93 </NPC><officeLabel>AULNAY SOUS BOIS CHRONOPOST</officeLabel><zipCode>93600</zipCode>
<infoCompList><name>Commentaire</name><value>Colis pris en charge par Chronopost, en cours d&apos;acheminement</value></infoCompList></events>
<events><code>TS </code><eventDate>2026-12-24T16:00:17+01:00</eventDate><eventLabel>Colis en cours d&apos;acheminement</eventLabel>
<highPriority>false</highPriority><NPC>93 </NPC><officeLabel>AULNAY SOUS BOIS CHRONOPOST</officeLabel><zipCode>93600</zipCode></events>
<skybillNumber>XR769584265TS</skybillNumber></listEventInfoComp></return></ns2:trackSkybillV2Response></soap:Body></soap:Envelope>`;

test('Chronopost : étapes en français, la plus récente d\'abord, lieu lisible, rien d\'interne', () => {
  const r = chronopost.lireEtapes(XML);
  assert.deepEqual(r.etapes.map((e) => e.libelle), [
    'Colis en cours d\'acheminement', 'Tri effectué dans l\'agence de départ', 'Colis en cours de préparation chez l\'expéditeur']);
  assert.equal(r.etapes[0].lieu, 'Aulnay Sous Bois (93600)');
  assert.equal(r.etapes[1].detail, 'Colis pris en charge par Chronopost, en cours d\'acheminement');
  assert.equal(r.etapes[2].lieu, '', '« Web Services » n\'est pas un lieu');
  assert.equal(r.point, 'CARREFOUR - LIEU DIT ROC RUE ADOLPHE BACH - 12200 - VILLEFRANCHE DE ROUERGUE');
  assert.equal(JSON.stringify(r).includes('GEO/'), false, 'numéro partenaire jamais renvoyé');
  assert.equal(chronopost.lireEtapes(XML.replace('<errorCode>0</errorCode>', '<errorCode>3</errorCode>')), null);
});

test('numéro seul : Chronopost (XR…TS) et GOFO (GFFR…) reconnus ; La Poste inchangé', () => {
  const c = transporteurDe('', 'XR769584265TS');
  assert.equal(c.transporteur, 'Chronopost');
  assert.equal(c.code17, 100273);
  assert.match(c.lien, /^https:\/\/www\.chronopost\.fr\/.+XR769584265TS$/);
  const g = transporteurDe('', 'GFFR26358174524432');
  assert.equal(g.code17, 191150);
  assert.equal(g.lien, 'https://www.gofo.com/fr/tracking-results/?id=GFFR26358174524432');
  assert.equal(transporteurDe('', 'LA123456789FR').code17, 6051);
  assert.equal(transporteurDe('', '6A08453827793').code17, 6051);
});

// ---------- Routes ----------
const MM = () => ({
  name: 'MM#6229119', createdAt: '2026-12-24T09:00:00Z', email: 'cliente@exemple.fr', cancelledAt: null,
  displayFulfillmentStatus: 'FULFILLED', customer: { defaultEmailAddress: { emailAddress: 'cliente@exemple.fr' } },
  fulfillments: [{ createdAt: '2026-12-24T12:19:00Z', status: 'SUCCESS',
    trackingInfo: [{ company: 'Chronopost', number: 'XR769584265TS', url: 'https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=XR769584265TS' }] }],
});
function serveur() {
  const app = express();
  app.use(express.json());
  app.use('/kits/suivi', suivi);
  return http.createServer(app).listen(0);
}
const appel = async (srv, method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
};
const chronoOk = () => { chronopost._cache.clear(); chronopost._http.fetch = async () => ({ ok: true, text: async () => XML }); };

test('commande « MM#6229119 » + e-mail (tapée avec ou sans MM#) : retrouvée, étapes Chronopost en français et point relais', async (t) => {
  chronoOk();
  t.mock.method(shopify, 'graphql', async () => ({ orders: { nodes: [MM()] } }));
  const srv = serveur();
  try {
    for (const commande of ['MM#6229119', '6229119', 'mm 6229119']) {
      const r = await appel(srv, 'POST', '/kits/suivi/commande', { commande, email: 'Cliente@Exemple.fr' });
      assert.equal(r.status, 200, commande);
      assert.equal(r.json.commande, 'MM#6229119');
      assert.equal(r.json.envois[0].etapes[0].libelle, 'Colis en cours d\'acheminement');
      assert.match(r.json.envois[0].point, /^CARREFOUR/);
    }
    const autre = await appel(srv, 'POST', '/kits/suivi/commande', { commande: 'MM#6229119', email: 'autre@exemple.fr' });
    assert.equal(autre.status, 404, 'mauvais e-mail : jamais de suivi');
  } finally { srv.close(); }
});

test('commande voisine en MM# (même début de numéro) : jamais renvoyée', async (t) => {
  t.mock.method(shopify, 'graphql', async () => ({ orders: { nodes: [{ ...MM(), name: 'MM#62291190' }] } }));
  const srv = serveur();
  try {
    assert.equal((await appel(srv, 'POST', '/kits/suivi/commande', { commande: '6229119', email: 'cliente@exemple.fr' })).status, 404);
  } finally { srv.close(); }
});

test('numéro Chronopost seul : étapes en français, mais pas le point relais (identité non vérifiée)', async () => {
  chronoOk();
  const srv = serveur();
  try {
    const r = await appel(srv, 'GET', '/kits/suivi/numero/XR769584265TS');
    assert.equal(r.status, 200);
    assert.equal(r.json.envoi.code17, 100273);
    assert.equal(r.json.envoi.etapes.length, 3);
    assert.equal(r.json.envoi.point, undefined);
  } finally { srv.close(); }
});

test('Chronopost en panne : la réponse reste la même qu\'avant (le widget prend le relais)', async () => {
  chronopost._cache.clear();
  chronopost._http.fetch = async () => { throw new Error('délai dépassé'); };
  const srv = serveur();
  try {
    const r = await appel(srv, 'GET', '/kits/suivi/numero/XR769584265TS');
    assert.equal(r.status, 200);
    assert.equal(r.json.envoi.code17, 100273);
    assert.equal(r.json.envoi.etapes, undefined);
  } finally { srv.close(); }
  // un numéro qui n'est pas Chronopost n'interroge jamais Chronopost
  let appels = 0;
  chronopost._http.fetch = async () => { appels += 1; return { ok: true, text: async () => XML }; };
  await suivi.enFrancais(transporteurDe('', '6A08453827793'));
  assert.equal(appels, 0);
});
