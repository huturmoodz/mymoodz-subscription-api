// Un seul mode de livraison chez MyLink. Shopify est simulé (aucun réseau).
// Cas réels reproduits (décembre 2026) : MM#6229919 et MM#6229839 (Express + relais, corrigées à la main par MyLink),
// MM#6229039 (relais + relais), et les commandes du nouveau profil « Abonnements » (Standard + Standard, Express + Standard).
process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
process.env.SHOPIFY_KITS_ACCESS_TOKEN = 'x';
process.env.DELAY_GUARD_MINUTES = '15';

const test = require('node:test');
const assert = require('node:assert/strict');

const shopify = require('../core/kits/shopify');
const delayGuard = require('../core/kits/delayGuard');
const shippingLines = require('../core/kits/shippingLines');

delayGuard._pause.ms = 0;

const MYLINK = { location: { id: 'gid://shopify/Location/126936613205', fulfillmentService: { id: 'gid://shopify/FulfillmentService/1' } } };
const QUAI = { location: { id: 'gid://shopify/Location/52778729626', fulfillmentService: null } };
const RELAIS = 'Livraison en point relais';
const EXPRESS = 'Livraison Express + suivi (2-3j)';
const line = (n, title, amount = '0.0', extra = {}) => ({
  id: `gid://shopify/ShippingLine/${n}`, title, isRemoved: false,
  code: title === RELAIS ? 'CHRONOPOST-11914-12055-5X' : title, source: title === RELAIS ? 'Chronopost' : 'shopify',
  currentDiscountedPriceSet: { shopMoney: { amount } }, ...extra,
});
const fo = (id, presentedName, extra = {}) => ({
  id, status: 'OPEN', requestStatus: 'UNSUBMITTED', assignedLocation: MYLINK,
  deliveryMethod: presentedName ? { methodType: 'SHIPPING', presentedName, serviceCode: presentedName === RELAIS ? 'CHRONOPOST-11914-12055-5X' : presentedName } : null,
  ...extra,
});
const SUB = { nodes: [{ id: 'li1', currentQuantity: 1, sellingPlan: { sellingPlanId: 'gid://shopify/SellingPlan/691553730901' } }, { id: 'li2', currentQuantity: 1, sellingPlan: null }] };
const ONE_TIME = { nodes: [{ id: 'li1', currentQuantity: 1, sellingPlan: null }] };
const order = (lines, fos, extra = {}) => ({
  id: 'gid://shopify/Order/9', name: 'MM#9', tags: [], cancelledAt: null, currencyCode: 'EUR',
  shippingLines: { nodes: lines }, lineItems: SUB, fulfillmentOrders: { nodes: fos }, relais: null, ...extra,
});
const ids = (arr) => (arr || []).map((l) => l.id.split('/').pop());

// ---------- Plan (calcul pur) ----------

test('MM#6229919 : Express pour ce colis + relais des envois suivants → on garde Express, on retire le relais', () => {
  const p = shippingLines.plan(order(
    [line(6779295105365, EXPRESS, '0.0'), line(6779295138133, RELAIS, '0.0')],
    [fo('quai', EXPRESS, { status: 'CLOSED', assignedLocation: QUAI }), fo('mylink', EXPRESS)]
  ));
  assert.equal(p.action, 'remove');
  assert.equal(p.keep.title, EXPRESS);
  assert.deepEqual(ids(p.remove), ['6779295138133']);
});

test('nouveau profil : Express payé 4,95 € + Standard des envois suivants → on garde Express', () => {
  const p = shippingLines.plan(order([line(2, EXPRESS, '4.95'), line(3, 'Standard', '0.0')], [fo('mylink', EXPRESS)]));
  assert.equal(p.action, 'remove');
  assert.equal(p.keep.title, EXPRESS);
  assert.deepEqual(ids(p.remove), ['3']);
});

test('deux lignes identiques (relais + relais, Standard + Standard) : on garde la première, on retire la seconde', () => {
  let p = shippingLines.plan(order([line(6771188728149, RELAIS), line(6771188695381, RELAIS, '0.0')], [fo('mylink', RELAIS)]));
  assert.equal(p.action, 'remove');
  assert.deepEqual(ids([p.keep]), ['6771188695381'], 'la plus ancienne, même si Shopify les renvoie dans le désordre');
  assert.deepEqual(ids(p.remove), ['6771188728149']);
  p = shippingLines.plan(order([line(10, 'Standard'), line(11, 'Standard')], [fo('mylink', 'Standard')]));
  assert.deepEqual([ids([p.keep]), ids(p.remove)], [['10'], ['11']]);
});

test('mode des demandes inconnu : la première ligne créée est celle de ce colis', () => {
  const p = shippingLines.plan(order([line(21, EXPRESS, '4.95'), line(22, 'Standard')], [fo('mylink', null)]));
  assert.equal(p.keep.title, EXPRESS);
  assert.deepEqual(ids(p.remove), ['22']);
});

test('jamais une ligne payée retirée : deux modes payés → à vérifier, rien ne change', () => {
  const p = shippingLines.plan(order([line(1, 'Standard', '3.89'), line(2, EXPRESS, '4.95')], [fo('mylink', 'Standard')]));
  assert.deepEqual(p, { action: 'alert', reason: 'deux_modes_payes' });
});

test('plusieurs modes sans abonnement → à vérifier, rien ne change', () => {
  assert.equal(shippingLines.plan(order([line(1, 'Standard'), line(2, RELAIS)], [fo('a', 'Standard')], { lineItems: ONE_TIME })).reason, 'plusieurs_modes_hors_abonnement');
});

test('demandes à des modes différents (boîtes ZÉRO ajoutées après coup) : la première ligne reste celle de ce colis', () => {
  const p = shippingLines.plan(order([line(1, EXPRESS, '4.95'), line(2, 'Standard')],
    [fo('quai', EXPRESS, { status: 'CLOSED', assignedLocation: QUAI }), fo('boites', 'Standard')]));
  assert.equal(p.action, 'remove');
  assert.equal(p.keep.title, EXPRESS);
});

test('toutes les demandes disent un autre mode que la première ligne → on ne devine pas', () => {
  const p = shippingLines.plan(order([line(1, 'Standard'), line(2, RELAIS)], [fo('a', RELAIS)]));
  assert.deepEqual(p, { action: 'alert', reason: 'mode_incertain' });
});

test('déjà chez MyLink (demande envoyée ou acceptée) : on ne touche plus à rien', () => {
  for (const requestStatus of ['SUBMITTED', 'ACCEPTED', 'CANCELLATION_REQUESTED']) {
    const p = shippingLines.plan(order([line(1, EXPRESS), line(2, RELAIS)], [fo('a', EXPRESS, { requestStatus })]));
    assert.deepEqual(p, { action: 'none', reason: 'deja_chez_mylink' }, requestStatus);
  }
});

test('un seul mode : rien (achat simple, renouvellement Standard, relais avec point choisi)', () => {
  assert.equal(shippingLines.plan(order([line(1, RELAIS)], [fo('a', RELAIS)], { lineItems: ONE_TIME })).action, 'none');
  assert.equal(shippingLines.plan(order([line(1, 'Standard')], [fo('a', 'Standard')])).action, 'none');
  assert.equal(shippingLines.plan(order([line(1, RELAIS)], [fo('a', RELAIS)], { relais: { value: '039CX' } })).action, 'none');
  assert.equal(shippingLines.plan(order([line(1, RELAIS), line(2, RELAIS)], [fo('a', RELAIS)], { cancelledAt: '2026-12-28T10:00:00Z' })).action, 'none');
});

test('renouvellement en point relais sans point choisi → Standard, au même prix', () => {
  let p = shippingLines.plan(order([line(1, RELAIS, '0.0')], [fo('a', RELAIS)]));
  assert.equal(p.action, 'swap');
  assert.deepEqual(ids(p.remove), ['1']);
  assert.deepEqual(p.add, { title: 'Standard', amount: '0.00' });
  p = shippingLines.plan(order([line(1, RELAIS, '3.49')], [fo('a', RELAIS)]));
  assert.deepEqual(p.add, { title: 'Standard', amount: '3.49' });
});

const INTL = 'Livraison à Domicile avec Suivi 4-6 Jours';

test('ancien abonnement « Livraison Offerte » (MM#6228819) : renommé « Standard » pour MyLink, même prix', () => {
  let p = shippingLines.plan(order([line(1, 'Livraison Offerte', '0.0')], [fo('a', 'Livraison Offerte')], { shippingAddress: { countryCodeV2: 'FR' } }));
  assert.equal(p.action, 'swap');
  assert.equal(p.why, 'nom_inconnu');
  assert.deepEqual(ids(p.remove), ['1']);
  assert.deepEqual(p.add, { title: 'Standard', amount: '0.00' });
  p = shippingLines.plan(order([line(1, 'Livraison Offerte', '3.89')], [fo('a', 'Livraison Offerte')]));
  assert.deepEqual(p.add, { title: 'Standard', amount: '3.89' }, 'adresse sans pays : France par défaut, prix gardé');
});

test('ancien abonnement hors de France : renommé au nom international connu de MyLink', () => {
  const p = shippingLines.plan(order([line(1, 'Livraison Offerte')], [fo('a', 'Livraison Offerte')], { shippingAddress: { countryCodeV2: 'BE' } }));
  assert.deepEqual(p.add, { title: INTL, amount: '0.00' });
});

test('comparaison au caractère près : « Standard » avec une espace en trop est corrigé', () => {
  const p = shippingLines.plan(order([line(1, 'Standard ')], [fo('a', 'Standard ')]));
  assert.equal(p.action, 'swap');
  assert.equal(p.add.title, 'Standard');
});

test('nom inconnu qui ressemble à un Express ou à un relais : on ne devine pas (à vérifier, rien ne change)', () => {
  assert.deepEqual(shippingLines.plan(order([line(1, 'Express 24h', '4.95')], [fo('a', 'Express 24h')])), { action: 'alert', reason: 'nom_inconnu_de_mylink' });
  const relaisInconnu = line(1, '2Shop Direct', '0.0', { code: 'CHRONOPOST-11914-12055-5X', source: 'Chronopost' });
  assert.deepEqual(shippingLines.plan(order([relaisInconnu], [fo('a', null)], { relais: { value: '1084P' } })), { action: 'alert', reason: 'nom_inconnu_de_mylink' });
});

test('noms connus de MyLink ou commande sans abonnement : rien ne change', () => {
  for (const t of ['Standard', EXPRESS, INTL]) {
    assert.equal(shippingLines.plan(order([line(1, t)], [fo('a', t)])).action, 'none', t);
  }
  assert.equal(shippingLines.plan(order([line(1, 'Livraison offerte')], [fo('a', 'Livraison offerte')], { lineItems: ONE_TIME })).action, 'none');
});

// ---------- Exécution (Shopify simulé) ----------

const calls = [];
let ORDER;
let failOn = null;
function mockShopify() {
  calls.length = 0;
  failOn = null;
  shopify.graphql = async (q, v) => {
    if (q.includes('query ModeLivraison')) return { order: JSON.parse(JSON.stringify(ORDER)) };
    const name = (q.match(/(orderEdit\w+)\(/) || [])[1];
    if (!name) throw new Error('requête inattendue');
    calls.push([name, v.line?.id || v.line?.title || v.line || null]);
    if (failOn === name) return { [name]: { userErrors: [{ field: null, message: 'refusé par Shopify' }] } };
    if (name === 'orderEditBegin') {
      return { orderEditBegin: { calculatedOrder: { id: 'gid://shopify/CalculatedOrder/1',
        shippingLines: ORDER.shippingLines.nodes.map((l) => ({ id: l.id.replace('ShippingLine', 'CalculatedShippingLine'), title: l.title, stagedStatus: 'NONE' })) },
      userErrors: [] } };
    }
    if (name === 'orderEditCommit') {
      // La ligne retirée disparaît de la commande
      const removed = new Set(calls.filter((c) => c[0] === 'orderEditRemoveShippingLine').map((c) => c[1].split('/').pop()));
      ORDER.shippingLines.nodes = ORDER.shippingLines.nodes.filter((l) => !removed.has(l.id.split('/').pop()));
    }
    return { [name]: { userErrors: [], calculatedOrder: { id: 'x' }, calculatedShippingLine: { id: 'y' }, order: { id: ORDER.id } } };
  };
  shopify.addTags = async (id, tags) => { calls.push(['tags', tags.join(',')]); ORDER.tags.push(...tags); };
}

test('on : édition de commande (début, retrait de la ligne des envois suivants, validation), client non prévenu', async () => {
  mockShopify();
  ORDER = order([line(6779295105365, EXPRESS), line(6779295138133, RELAIS)], [fo('mylink', EXPRESS)]);
  delete process.env.SHIPPING_CLEANUP;
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.changed, true);
  assert.deepEqual(calls, [
    ['orderEditBegin', null],
    ['orderEditRemoveShippingLine', 'gid://shopify/CalculatedShippingLine/6779295138133'],
    ['orderEditCommit', null],
  ]);
  assert.deepEqual(ORDER.shippingLines.nodes.map((l) => l.title), [EXPRESS]);
});

test('renouvellement relais sans point : retrait + ligne Standard au même prix, dans la même édition', async () => {
  mockShopify();
  ORDER = order([line(5, RELAIS, '0.0')], [fo('mylink', RELAIS)]);
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.changed, true);
  assert.deepEqual(calls.map((c) => c[0]), ['orderEditBegin', 'orderEditRemoveShippingLine', 'orderEditAddShippingLine', 'orderEditCommit']);
  assert.equal(calls[2][1], 'Standard');
});

test('ancien abonnement « Livraison Offerte » : remplacé par « Standard » dans la même édition, avec une note claire', async () => {
  mockShopify();
  ORDER = order([line(6, 'Livraison Offerte', '0.0')], [fo('mylink', 'Livraison Offerte')], { shippingAddress: { countryCodeV2: 'FR' } });
  let note = null;
  const real = shopify.graphql;
  shopify.graphql = async (q, v) => { if (q.includes('orderEditCommit')) note = v.note; return real(q, v); };
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.changed, true);
  assert.deepEqual(calls.map((c) => c[0]), ['orderEditBegin', 'orderEditRemoveShippingLine', 'orderEditAddShippingLine', 'orderEditCommit']);
  assert.equal(calls[1][1], 'gid://shopify/CalculatedShippingLine/6');
  assert.equal(calls[2][1], 'Standard');
  assert.match(note, /inconnu de MyLink \(« Livraison Offerte »\) remplacé par « Standard »/);
});

test('dry : note seulement ; off : ne lit même pas la commande', async () => {
  mockShopify();
  ORDER = order([line(1, EXPRESS), line(2, RELAIS)], [fo('mylink', EXPRESS)]);
  process.env.SHIPPING_CLEANUP = 'dry';
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.dry, true);
  assert.deepEqual(calls, []);
  process.env.SHIPPING_CLEANUP = 'off';
  assert.equal((await shippingLines.ensureSingleMode(ORDER.id)).reason, 'desactive');
  delete process.env.SHIPPING_CLEANUP;
});

test('édition refusée par Shopify : pas d\'erreur, tag mmz-livraison-a-verifier (une seule fois)', async () => {
  mockShopify();
  ORDER = order([line(1, EXPRESS), line(2, RELAIS)], [fo('mylink', EXPRESS)]);
  failOn = 'orderEditCommit';
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.action, 'alert');
  assert.deepEqual(calls.at(-1), ['tags', shippingLines.TAG]);
  await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(calls.filter((c) => c[0] === 'tags').length, 1);
});

test('ligne introuvable dans l\'édition : rien n\'est validé', async () => {
  mockShopify();
  ORDER = order([line(1, EXPRESS), line(2, RELAIS)], [fo('mylink', EXPRESS)]);
  const real = shopify.graphql;
  shopify.graphql = async (q, v) => {
    const res = await real(q, v);
    if (res.orderEditBegin) res.orderEditBegin.calculatedOrder.shippingLines = [];
    return res;
  };
  const r = await shippingLines.ensureSingleMode(ORDER.id);
  assert.equal(r.reason, 'ligne_introuvable');
  assert.ok(!calls.some((c) => c[0] === 'orderEditCommit'));
});

// ---------- Dans le délai logisticien ----------

const MIN = 60000;
const now = Date.parse('2026-12-28T12:00:00Z');
const kitOrder = () => ({
  id: 'gid://shopify/Order/9', name: 'MM#9', createdAt: new Date(now - 16 * MIN).toISOString(),
  displayFinancialStatus: 'PAID', tags: [], lineItems: { nodes: [] },
  fulfillmentOrders: { nodes: [{ id: 'mylink', status: 'OPEN', requestStatus: 'UNSUBMITTED', fulfillmentHolds: [], assignedLocation: MYLINK,
    lineItems: { nodes: [{ id: 'fl1', remainingQuantity: 1, requiresShipping: true, lineItem: { variant: { id: 'gid://shopify/ProductVariant/1' } } }] } }] },
});

test('à 15 min : la ligne des envois suivants est retirée AVANT l\'envoi à MyLink, puis la commande part', async () => {
  mockShopify();
  ORDER = order([line(1, EXPRESS, '4.95'), line(2, 'Standard')], [fo('mylink', EXPRESS)]);
  let KIT = kitOrder();
  shopify.getOrder = async () => JSON.parse(JSON.stringify(KIT));
  shopify.submitFulfillmentRequest = async (id) => { calls.push(['submit', id]); KIT.fulfillmentOrders.nodes[0].requestStatus = 'SUBMITTED'; };
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now), 1);
  assert.deepEqual(calls.map((c) => c[0]), ['orderEditBegin', 'orderEditRemoveShippingLine', 'orderEditCommit', 'submit']);
});

test('nettoyage impossible : la commande part quand même (comme avant), avec le tag à vérifier', async () => {
  mockShopify();
  ORDER = order([line(1, EXPRESS, '4.95'), line(2, 'Standard')], [fo('mylink', EXPRESS)]);
  failOn = 'orderEditBegin';
  const KIT = kitOrder();
  shopify.getOrder = async () => JSON.parse(JSON.stringify(KIT));
  shopify.submitFulfillmentRequest = async (id) => { calls.push(['submit', id]); };
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now), 1);
  assert.deepEqual(calls.map((c) => c[0]), ['orderEditBegin', 'tags', 'submit']);
});

test('lecture impossible (Shopify en panne) : la commande part comme avant, sans tag', async () => {
  mockShopify();
  shopify.graphql = async () => { throw new Error('Shopify HTTP 503 après 5 tentatives'); };
  const KIT = kitOrder();
  shopify.getOrder = async () => JSON.parse(JSON.stringify(KIT));
  shopify.submitFulfillmentRequest = async (id) => { calls.push(['submit', id]); };
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now), 1);
  assert.deepEqual(calls.map((c) => c[0]), ['submit']);
});
