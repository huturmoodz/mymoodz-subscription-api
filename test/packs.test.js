// Tests du « pack à composer » (Pack Découverte ZÉRO, saveurs au choix), sans réseau : Shopify est simulé.
// La variante du pack porte le diffuseur (vrai colis) et la composition ; le serveur ajoute les boîtes à 0 €.
// Règles vérifiées : jamais le diffuseur seul, jamais la ligne du pack close sans expédition, le pack
// « 1 de chaque » jamais touché, les recharges inchangées.
// Lancer : node --test test/
process.env.KITS_LIVE = 'true';
process.env.KITS_CUSTOMER_SECRET = 'test-secret';
process.env.SEAL_API_TOKEN = 'x';
process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
process.env.SHOPIFY_KITS_ACCESS_TOKEN = 'x';
const PACK = '99900000000001';   // variante « pack à composer » 1 mois (fictive : 4 boîtes + diffuseur)
const PACK2 = '99900000000002';  // variante fictive 2 mois (8 boîtes), pour vérifier que le nombre suit la config
process.env.KITS_CONFIG = JSON.stringify({ packs: {
  [PACK]: { boxes: 4, label: 'Pack Découverte ZÉRO 4 Saveurs (saveurs au choix)', sku: 'PACK-ZERO-CHOIX-12' },
  [PACK2]: { boxes: 8, label: 'Pack 2 mois (saveurs au choix)', sku: 'PACK-ZERO-CHOIX-24' },
} });

const test = require('node:test');
const assert = require('node:assert/strict');

const MEN = '55665971560789', CIT = '55665971593557', PAS = '55665971626325', FRA = '55665971659093';
const M1 = '55725002883413';                 // Recharge ZÉRO Saveurs 1 mois
const MIX12 = '55290071023957';              // Pack Découverte « 1 de chaque » (PACK-ZERO-MIX-12) : jamais touché
const SEM = '55701048525141';                // Pack 1 semaine Menthe : jamais touché

const shopify = require('../core/kits/shopify');
const calls = [];
let ORDER;
const MYLINK = { location: { id: 'gid://shopify/Location/126936613205', fulfillmentService: { id: 'gid://shopify/FulfillmentService/1' } } };
const foLine = (variant, qty) => ({ id: 'fl' + variant, remainingQuantity: qty, requiresShipping: true,
  lineItem: { variant: { id: `gid://shopify/ProductVariant/${variant}` } } });

shopify.getOrder = async () => JSON.parse(JSON.stringify(ORDER));
shopify.holdFulfillmentOrder = async (id, notes, handle = 'mmz-kit') => {
  calls.push(['hold', id, handle]);
  ORDER.fulfillmentOrders.nodes.forEach((f) => { if (f.id === id) { f.fulfillmentHolds.push({ id: 'h' + handle + id, handle, reasonNotes: notes }); f.status = 'ON_HOLD'; } });
};
shopify.releaseFulfillmentOrderHold = async (id, holdIds) => {
  calls.push(['release', id]);
  ORDER.fulfillmentOrders.nodes.forEach((f) => { if (f.id === id) { f.fulfillmentHolds = f.fulfillmentHolds.filter((h) => !holdIds.includes(h.id)); if (!f.fulfillmentHolds.length) f.status = 'OPEN'; } });
};
// Comme Shopify : les boîtes ajoutées arrivent dans une nouvelle demande d'expédition (MyLink les regroupe
// ensuite avec le diffuseur dans un seul colis, constaté sur MM#6229109 et MM#6228829).
shopify.addVariantsToOrder = async (id, adds) => {
  calls.push(['add', adds]);
  adds.forEach((a) => ORDER.lineItems.nodes.push({ id: 'n' + a.variantId, quantity: a.quantity, currentQuantity: a.quantity,
    variant: { id: `gid://shopify/ProductVariant/${a.variantId}` }, customAttributes: [] }));
  ORDER.fulfillmentOrders.nodes.push({ id: 'foBoxes', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK,
    lineItems: { nodes: adds.map((a) => foLine(a.variantId, a.quantity)) } });
};
shopify.removeVariantsFromOrder = async (id, reds) => {
  calls.push(['remove', reds]);
  reds.forEach((r) => { let left = r.quantity; ORDER.lineItems.nodes.filter((l) => l.variant.id.endsWith('/' + r.variantId)).forEach((l) => { const k = Math.min(left, l.currentQuantity); l.currentQuantity -= k; left -= k; }); });
};
shopify.fulfillWithoutShipping = async (id) => calls.push(['close', id]);
shopify.addTags = async (id, tags) => { calls.push(['tags', tags]); ORDER.tags.push(...tags); };
shopify.removeTags = async (id, tags) => { calls.push(['untag', tags]); ORDER.tags = ORDER.tags.filter((t) => !tags.includes(t)); };

const { processOrder, computeExpected } = require('../core/kits/orderFlow');
const config = require('../core/kits/config');

const line = (variant, qty, compose) => ({
  id: 'l' + variant, quantity: qty, currentQuantity: qty,
  variant: { id: `gid://shopify/ProductVariant/${variant}` },
  customAttributes: compose ? [{ key: '_moodz_compose', value: compose }, { key: '_moodz_compose_id', value: 'c1' }] : [],
});
/** Commande : une demande d'expédition MyLink par ligne physique de départ (le pack = le diffuseur). */
const order = (lines) => ({
  id: 'gid://shopify/Order/1', name: '#1', tags: [], cancelledAt: null, displayFulfillmentStatus: 'UNFULFILLED',
  createdAt: new Date().toISOString(), customAttributes: [],
  lineItems: { nodes: lines },
  fulfillmentOrders: { nodes: [{ id: 'foPack', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK,
    lineItems: { nodes: lines.map((l) => foLine(l.variant.id.split('/').pop(), l.currentQuantity)) } }] },
});
const added = () => calls.filter((c) => c[0] === 'add').flatMap((c) => c[1]);
const boxesIn = () => {
  const m = {};
  for (const l of ORDER.lineItems.nodes) {
    const v = l.variant.id.split('/').pop();
    if (config.isBoxVariant(v) && l.currentQuantity > 0) m[v] = (m[v] || 0) + l.currentQuantity;
  }
  return m;
};
const closed = () => calls.filter((c) => c[0] === 'close').map((c) => c[1]);
const holdsOn = (foId) => (ORDER.fulfillmentOrders.nodes.find((f) => f.id === foId)?.fulfillmentHolds || []).map((h) => h.handle);

test('config : pack à composer reconnu, le pack « 1 de chaque » et les recharges non', () => {
  assert.equal(config.isPackVariant(PACK), true);
  assert.equal(config.packBoxesOf(PACK), 4);
  assert.equal(config.packBoxesOf(PACK2), 8);
  assert.equal(config.isPackVariant(MIX12), false);
  assert.equal(config.isPackVariant(M1), false);
  assert.equal(config.isParentVariant(PACK), false, 'le pack n\'est pas une « Recharge » (sinon sa ligne serait close sans expédition)');
});

test('pack 4 × Citron → attente, 4 Citron ajoutées à 0 €, libéré, tag ok, ligne du pack (diffuseur) JAMAIS close', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(calls[0][0], 'hold', 'verrou avant toute modification');
  assert.deepEqual(added(), [{ variantId: CIT, quantity: 4 }]);
  assert.deepEqual(boxesIn(), { [CIT]: 4 });
  assert.deepEqual(closed(), [], 'aucune demande close sans expédition : le diffuseur part');
  assert.deepEqual(holdsOn('foPack'), [], 'notre verrou est levé');
  assert.ok(ORDER.tags.includes('mmz-kit-ok'));
});

test('pack 3 Citron + 1 Menthe → exactement ces boîtes', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:3,${MEN}:1`)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(boxesIn(), { [CIT]: 3, [MEN]: 1 });
});

test('2 packs (quantité 2), composition par pack 4 Citron → 8 Citron', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 2, `${CIT}:4`)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(boxesIn(), { [CIT]: 8 });
});

test('le nombre de boîtes suit la config du pack (8 pour une variante 2 mois)', async () => {
  calls.length = 0;
  ORDER = order([line(PACK2, 1, `${PAS}:4,${FRA}:4`)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(boxesIn(), { [PAS]: 4, [FRA]: 4 });
});

test('rejouer la même commande ne rajoute rien (idempotent)', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  await processOrder('1');
  const before = added().length;
  await processOrder('1');
  assert.equal(added().length, before, 'aucun second ajout');
  assert.deepEqual(boxesIn(), { [CIT]: 4 });
});

test('pack « 1 de chaque » (PACK-ZERO-MIX-12) et pack 1 semaine → aucune action (recette MyLink fixe)', async () => {
  calls.length = 0;
  ORDER = order([line(MIX12, 1)]);
  const r = await processOrder('1');
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'pas_de_kit');
  ORDER = order([line(SEM, 1)]);
  const r2 = await processOrder('1');
  assert.equal(r2.skipped, true);
  assert.deepEqual(calls.filter((c) => ['add', 'hold', 'close', 'tags'].includes(c[0])), []);
});

test('pack sans composition (variante achetée hors sélecteur) → bloqué + erreur, rien ajouté, diffuseur retenu', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.match(r.reason, /pack_sans_saveurs/);
  assert.deepEqual(added(), []);
  assert.deepEqual(holdsOn('foPack'), ['mmz-kit'], 'le diffuseur ne part pas seul');
  assert.ok(ORDER.tags.includes('mmz-kit-erreur'), 'alerte e-mail via Flow');
});

test('composition trafiquée (5 boîtes, ou saveur inconnue) → bloqué + erreur, rien ajouté', async () => {
  for (const bad of [`${CIT}:5`, `${CIT}:3,123456:1`, `${CIT}:2`]) {
    calls.length = 0;
    ORDER = order([line(PACK, 1, bad)]);
    const r = await processOrder('1');
    assert.equal(r.error, true, bad);
    assert.deepEqual(added(), [], bad);
    assert.deepEqual(holdsOn('foPack'), ['mmz-kit'], bad);
  }
});

test('boîtes gratuites en plus du pack (abus, plus de boîtes que prévu) → bloqué, rien ajouté', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`), line(MEN, 6)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.match(r.reason, /surplus_de_boites/);
  assert.deepEqual(added(), []);
});

test('pack composé + recharge composée dans la même commande → les deux servies, seule la ligne Recharge est close', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`), line(M1, 1, `${MEN}:2,${FRA}:2`)]);
  ORDER.fulfillmentOrders.nodes = [
    { id: 'foPack', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(PACK, 1)] } },
    { id: 'foRecharge', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(M1, 1)] } },
  ];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(r.total, 8);
  assert.deepEqual(boxesIn(), { [CIT]: 4, [MEN]: 2, [FRA]: 2 });
  assert.deepEqual(closed(), ['foRecharge'], 'la ligne Recharge (rien de physique) est close, le pack jamais');
});

test('pack composé + recharge ajoutée après achat sans saveurs → la recharge reprend les saveurs du pack', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:3,${PAS}:1`), line(M1, 1)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(boxesIn(), { [CIT]: 6, [PAS]: 2 });
});

test('pack sans composition + recharge sans saveurs → bloqué, rien n\'est deviné', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1), line(M1, 1)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.match(r.reason, /pack_sans_saveurs/);
  assert.match(r.reason, /recharge_sans_saveurs/);
  assert.deepEqual(added(), []);
});

test('annulation : le pack est retiré de la commande → ses boîtes à 0 € sont retirées aussi', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  await processOrder('1');
  ORDER.lineItems.nodes.find((l) => l.id === 'l' + PACK).currentQuantity = 0;   // article annulé
  calls.length = 0;
  const r = await processOrder('1');
  assert.equal(r.cancelled, true);
  assert.deepEqual(calls.find((c) => c[0] === 'remove')[1], [{ variantId: CIT, quantity: 4 }]);
  assert.deepEqual(boxesIn(), {});
});

test('annulation partielle : 2 packs → 1 annulé, les 4 boîtes en trop sont retirées', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 2, `${CIT}:4`)]);
  await processOrder('1');
  ORDER.lineItems.nodes.find((l) => l.id === 'l' + PACK).currentQuantity = 1;
  calls.length = 0;
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(boxesIn(), { [CIT]: 4 });
});

test('panne pendant l\'ajout des boîtes → la commande reste retenue + tag erreur (jamais le diffuseur seul)', async () => {
  calls.length = 0;
  const saved = shopify.addVariantsToOrder;
  shopify.addVariantsToOrder = async () => { calls.push(['add-ko']); throw new Error('Shopify 503'); };
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.match(r.reason, /ajout_des_boites_impossible/);
  assert.deepEqual(holdsOn('foPack'), ['mmz-kit']);
  assert.ok(ORDER.tags.includes('mmz-kit-erreur'));
  assert.ok(!calls.some((c) => c[0] === 'release'), 'rien n\'est libéré');
  // Le webhook suivant (tag ajouté) retente : l'ajout passe, l'erreur est retirée, la commande part.
  shopify.addVariantsToOrder = saved;
  calls.length = 0;
  const r2 = await processOrder('1');
  assert.equal(r2.done, true);
  assert.deepEqual(boxesIn(), { [CIT]: 4 });
  assert.ok(!ORDER.tags.includes('mmz-kit-erreur'));
  assert.deepEqual(holdsOn('foPack'), []);
});

test('délai logisticien actif : diffuseur et boîtes restent retenus 15 min, puis partent ensemble', async () => {
  calls.length = 0;
  process.env.DELAY_GUARD_MINUTES = '15';
  const delayGuard = require('../core/kits/delayGuard');
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  ORDER.fulfillmentOrders.nodes[0].requestStatus = 'UNSUBMITTED';
  await delayGuard.protect(await shopify.getOrder('1'));                    // à la création (webhook)
  assert.deepEqual(holdsOn('foPack'), ['mmz-delai']);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(holdsOn('foPack'), ['mmz-delai'], 'notre verrou levé, le délai reste');
  assert.deepEqual(holdsOn('foBoxes'), ['mmz-delai'], 'les boîtes ajoutées prennent le même délai');
  const later = Date.now() + 16 * 60000;
  const o = await shopify.getOrder('1');
  assert.deepEqual(delayGuard.toRelease(o, later).map((x) => x.fo.id).sort(), ['foBoxes', 'foPack'], 'levés ensemble à 15 min');
  delete process.env.DELAY_GUARD_MINUTES;
});

test('commande de test (_mmz_test=1) : diffuseur et boîtes gardent l\'attente « mmz-test »', async () => {
  calls.length = 0;
  ORDER = order([line(PACK, 1, `${CIT}:4`)]);
  ORDER.customAttributes = [{ key: '_mmz_test', value: '1' }];
  const r = await processOrder('1');
  assert.equal(r.test, true);
  assert.deepEqual(holdsOn('foPack'), ['mmz-test']);
  assert.deepEqual(holdsOn('foBoxes'), ['mmz-test']);
});

test('calcul pur : avec un pack configuré, une commande de recharge seule donne exactement le même résultat', () => {
  const o = order([line(M1, 2, `${MEN}:4`)]);
  const ctx = computeExpected(o);
  assert.equal(ctx.target, 8);
  assert.deepEqual([...ctx.expected.entries()], [[MEN, 8]]);
  assert.deepEqual(ctx.problems, []);
});

// ---------- Stock : pack à composer = diffuseur fixe + boîtes au choix ----------
const { buildBundles } = require('../core/stock/bundles');
const { computeTargets, pendingDemand } = require('../core/stock/sync');

test('stock : PACK-ZERO-CHOIX-12 = le plus petit entre diffuseurs et (boîtes ZÉRO / 4) ; les autres packs inchangés', () => {
  const b = buildBundles();
  assert.equal(b['PACK-ZERO-CHOIX-12'].type, 'mixed');
  assert.equal(b['PACK-ZERO-MIX-12'].type, 'fixed');
  assert.equal(b['REC-ZERO-1M'].type, 'pool');
  const stock = { 'DIFF-RECH': 10, 'BTE-ZERO-MEN-03': 30, 'BTE-ZERO-CIT-03': 2, 'BTE-ZERO-PAS-03': 0, 'BTE-ZERO-FRA-03': 8 };
  const t = computeTargets(b, stock);
  assert.equal(t['PACK-ZERO-CHOIX-12'], 10, 'limité par les diffuseurs (40 boîtes / 4 = 10, 10 diffuseurs)');
  assert.equal(t['REC-ZERO-1M'], 10);
  assert.equal(t['PACK-ZERO-MIX-12'], 0, 'le pack 1 de chaque reste limité par la Pastèque');
  assert.equal(computeTargets(b, { ...stock, 'DIFF-RECH': 3 })['PACK-ZERO-CHOIX-12'], 3);
  assert.equal(computeTargets(b, { ...stock, 'BTE-ZERO-MEN-03': 1 })['PACK-ZERO-CHOIX-12'], 2, '11 boîtes / 4 = 2');
});

test('stock : une vente de pack à composer pas encore expédiée retient 1 diffuseur (ses boîtes ont leurs propres lignes)', () => {
  const b = buildBundles();
  const orders = [{ lineItems: { nodes: [
    { sku: 'PACK-ZERO-CHOIX-12', unfulfilledQuantity: 2, currentQuantity: 2, variant: { id: 'gid://shopify/ProductVariant/1' } },
    { sku: 'PACK-ZERO-MIX-12', unfulfilledQuantity: 1, currentQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/2' } },
  ] } }];
  const d = pendingDemand(orders, { bundles: b, masterVariantIds: new Set(), componentOfSku: {} });
  assert.equal(d['DIFF-RECH'], 3, '2 packs à composer + 1 pack 1 de chaque');
  assert.equal(d['BTE-ZERO-CIT-03'], 1, 'seulement la boîte du pack 1 de chaque');
});

test('rattrapage après panne : un pack à composer sans tag mmz-kit-ok n\'est jamais envoyé à MyLink (même attente levée)', () => {
  const delayGuard = require('../core/kits/delayGuard');
  const now = Date.now();
  const o = order([line(PACK, 1)]);                       // pack sans composition, serveur en panne : boîtes jamais ajoutées
  o.createdAt = new Date(now - 40 * 60000).toISOString();  // Flow a levé son attente à 15 min
  o.displayFinancialStatus = 'PAID';
  o.fulfillmentOrders.nodes[0].requestStatus = 'UNSUBMITTED';
  assert.deepEqual(delayGuard.toRequest(o, now, 15), [], 'le diffuseur ne part pas seul');
  o.tags = ['mmz-kit-ok'];                                 // boîtes ajoutées par le serveur
  assert.deepEqual(delayGuard.toRequest(o, now, 15).map((f) => f.id), ['foPack']);
  const r = order([line(M1, 1, `${MEN}:4`)]);              // recharge : inchangé
  r.createdAt = o.createdAt; r.displayFinancialStatus = 'PAID';
  r.fulfillmentOrders.nodes[0].requestStatus = 'UNSUBMITTED';
  assert.deepEqual(delayGuard.toRequest(r, now, 15).map((f) => f.id), ['foPack'], 'les autres commandes partent comme avant');
});
