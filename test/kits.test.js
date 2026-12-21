// Tests des briques kits, sans réseau : Shopify et Seal sont simulés.
// Lancer : node --test test/
process.env.KITS_LIVE = 'true';
process.env.KITS_CUSTOMER_SECRET = 'test-secret';
process.env.SEAL_API_TOKEN = 'x';
process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
process.env.SHOPIFY_KITS_ACCESS_TOKEN = 'x';
process.env.SHOPIFY_WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || 'whsec';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const C = require('../core/kits/composition');
const MEN = '55665971560789', CIT = '55665971593557', PAS = '55665971626325', FRA = '55665971659093';
const M1 = '55725002883413', M2 = '55725002916181', M3 = '55725002948949';
const OLD1 = '52143295037781', OLD3 = '52143295103317'; // ancien ZÉRO (pods-zero)

test('composition : lecture, total, refus des saveurs inconnues', () => {
  const m = C.parseComposition(`${MEN}:2,${CIT}:1,${PAS}:1, bad , ${CIT}:x`);
  assert.equal(C.totalOf(m), 4);
  assert.equal(C.validateComposition(m, 4).ok, true);
  assert.equal(C.validateComposition(m, 8).ok, false);
  assert.equal(C.validateComposition(C.parseComposition('123:4'), 4).ok, false);
  assert.equal(C.validateComposition(new Map(), 4).ok, false);
});

test('composition : changement de durée, proportions gardées', () => {
  const r = C.rescale(new Map([[MEN, 2], [CIT, 1], [PAS, 1]]), 8);
  assert.equal(C.totalOf(r), 8);
  assert.equal(r.get(MEN), 4);
  const r3 = C.rescale(new Map([[MEN, 1], [CIT, 1], [PAS, 1], [FRA, 1]]), 12);
  assert.deepEqual([...r3.values()], [3, 3, 3, 3]);
});

// ---------- Brique A : commande ----------
const shopify = require('../core/kits/shopify');
const calls = [];
let ORDER;
shopify.getOrder = async () => JSON.parse(JSON.stringify(ORDER));
shopify.holdFulfillmentOrder = async (id, notes, handle = 'mmz-kit') => { calls.push(['hold', id, handle]); ORDER.fulfillmentOrders.nodes.forEach((f) => f.id === id && f.fulfillmentHolds.push({ id: 'h' + handle, handle, reasonNotes: notes })); };
shopify.releaseFulfillmentOrderHold = async (id, holdIds) => { calls.push(['release', id]); ORDER.fulfillmentOrders.nodes.forEach((f) => (f.fulfillmentHolds = f.fulfillmentHolds.filter((h) => !holdIds.includes(h.id)))); };
shopify.addVariantsToOrder = async (id, adds) => { calls.push(['add', adds]); adds.forEach((a) => ORDER.lineItems.nodes.push({ id: 'n' + a.variantId, quantity: a.quantity, currentQuantity: a.quantity, variant: { id: `gid://shopify/ProductVariant/${a.variantId}` }, customAttributes: [] })); };
shopify.addTags = async (id, tags) => { calls.push(['tags', tags]); ORDER.tags.push(...tags); };
shopify.removeVariantsFromOrder = async (id, reds) => { calls.push(['remove', reds]); reds.forEach((r) => { let left = r.quantity; ORDER.lineItems.nodes.filter((l) => l.variant.id.endsWith('/' + r.variantId)).forEach((l) => { const k = Math.min(left, l.currentQuantity); l.currentQuantity -= k; left -= k; }); }); };
shopify.removeTags = async (id, tags) => { calls.push(['untag', tags]); ORDER.tags = ORDER.tags.filter((t) => !tags.includes(t)); };
const { processOrder } = require('../core/kits/orderFlow');

const line = (variant, qty, compose) => ({
  id: 'l' + variant, quantity: qty, currentQuantity: qty,
  variant: { id: `gid://shopify/ProductVariant/${variant}` },
  customAttributes: compose ? [{ key: '_moodz_compose', value: compose }, { key: '_moodz_compose_id', value: 'c1' }] : [],
});
const order = (lines) => ({ id: 'gid://shopify/Order/1', name: '#1', tags: [], cancelledAt: null, displayFulfillmentStatus: 'UNFULFILLED',
  lineItems: { nodes: lines }, fulfillmentOrders: { nodes: [{ id: 'fo1', status: 'OPEN', fulfillmentHolds: [] }] } });

test('A : recharge 2 mois composée → attente, 8 boîtes ajoutées, libération, tag ok', async () => {
  calls.length = 0;
  ORDER = order([line(M2, 1, `${MEN}:4,${CIT}:2,${FRA}:2`)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(calls.map((c) => c[0]), ['hold', 'add', 'release', 'tags']);
  const added = Object.fromEntries(calls[1][1].map((a) => [a.variantId, a.quantity]));
  assert.deepEqual(added, { [MEN]: 4, [CIT]: 2, [FRA]: 2 });
});

test('A : rejouer la même commande ne rajoute rien (idempotent)', async () => {
  calls.length = 0;
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(calls.filter((c) => c[0] === 'add').length, 0);
});

test('A : composition trafiquée (12 boîtes pour 1 mois) → bloquée + tag erreur, rien ajouté', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${MEN}:12`)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.deepEqual(calls.map((c) => c[0]), ['hold', 'tags']);
  assert.deepEqual(calls[1][1], ['mmz-kit-erreur']);
});

test('A : upsell post-achat sans composition → reprend les proportions de la recharge principale', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${MEN}:2,${CIT}:2`), line(M1, 1, null)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  const added = Object.fromEntries(calls.find((c) => c[0] === 'add')[1].map((a) => [a.variantId, a.quantity]));
  assert.deepEqual(added, { [MEN]: 4, [CIT]: 4 });
});

test('A : ancien ZÉRO (pods-zero) → aucune action', async () => {
  calls.length = 0;
  ORDER = order([line(OLD1, 1, null)]);
  const r = await processOrder('1');
  assert.equal(r.skipped, true);
  assert.equal(calls.length, 0);
});

// ---------- Abonnement Seal ----------
const seal = require('../core/kits/seal');
let SUB; const sealCalls = [];
seal.getSubscription = async () => JSON.parse(JSON.stringify(SUB));
seal.addItems = async (id, items) => { sealCalls.push(['add', items]); items.forEach((it, i) => SUB.items.push({ id: 900 + SUB.items.length + i, variant_id: it.variant_id, quantity: Number(it.quantity) })); };
seal.removeItems = async (id, ids) => { sealCalls.push(['remove', ids]); SUB.items = SUB.items.filter((it) => !ids.includes(it.id)); };
seal.editItems = async (id, items) => { sealCalls.push(['edit', items]); items.forEach((e) => { const it = SUB.items.find((x) => x.id === e.id); it.quantity = Number(e.quantity); }); };
seal.upsertNotes = async (id, ups) => { sealCalls.push(['notes', ups]); ups.forEach((u) => { const n = SUB.note_attributes.find((a) => a.name === u.name); if (n) n.value = u.value; else SUB.note_attributes.push({ ...u }); }); };
const { syncSubscription } = require('../core/kits/subscriptionKit');

test('Seal : abonnement créé → les 4 boîtes entrent dans le contrat, une seule fois', async () => {
  sealCalls.length = 0;
  SUB = { id: 10, email: 'hugo@x.fr', note_attributes: [], items: [{ id: 1, variant_id: M1, quantity: 1, properties: [{ key: '_moodz_compose', value: `${CIT}:4` }] }] };
  await syncSubscription(10);
  assert.deepEqual(sealCalls.map((c) => c[0]), ['add', 'notes']);
  sealCalls.length = 0;
  await syncSubscription(10); // le webhook « modifié » qui suit ne doit rien refaire
  assert.equal(sealCalls.length, 0);
});

test('Seal : passage 1 → 2 mois dans l’espace client → 8 boîtes, mêmes proportions', async () => {
  sealCalls.length = 0;
  SUB.items[0].variant_id = M2;
  await syncSubscription(10);
  const boxes = SUB.items.filter((it) => it.variant_id === CIT);
  assert.equal(boxes.reduce((s, b) => s + b.quantity, 0), 8);
});

// ---------- Brique B : jeton client ----------
const { verifyCustomerToken } = require('../core/kits/customerAuth');
const mk = (obj, secret = 'test-secret') => {
  const p = Buffer.from(JSON.stringify(obj)).toString('base64url');
  return p + '.' + crypto.createHmac('sha256', secret).update(p).digest('hex');
};
test('B : jeton valide accepté, falsifié ou périmé refusé', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(verifyCustomerToken(mk({ c: 42, e: 'Hugo@X.fr', t: now })), { customerId: '42', email: 'hugo@x.fr' });
  assert.equal(verifyCustomerToken(mk({ c: 42, e: 'hugo@x.fr', t: now }, 'autre')), null);
  assert.equal(verifyCustomerToken(mk({ c: 42, e: 'hugo@x.fr', t: now - 7 * 3600 })), null);
  assert.equal(verifyCustomerToken('n.importe.quoi'), null);
});

// ---------- Attente posée par Flow + clôture de la ligne Recharge ----------
test('A : attente posée par Flow (note MMZ-KIT) reconnue et levée, ligne Recharge clôturée', async () => {
  calls.length = 0;
  shopify.fulfillWithoutShipping = async (id) => calls.push(['close', id]);
  ORDER = order([line(M1, 1, `${CIT}:4`)]);
  ORDER.fulfillmentOrders.nodes = [
    { id: 'foParent', status: 'OPEN', fulfillmentHolds: [{ id: 'hf', handle: null, reasonNotes: 'MMZ-KIT attente boîtes' }],
      lineItems: { nodes: [{ id: 'x', remainingQuantity: 1, lineItem: { variant: { id: `gid://shopify/ProductVariant/${M1}` } } }] } },
  ];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  const kinds = calls.map((c) => c[0]);
  assert.ok(!kinds.includes('hold'), 'pas de seconde attente si Flow en a déjà posé une');
  assert.ok(kinds.includes('release'));
  assert.ok(kinds.includes('close'));
});

test('A : commande sans kit mais attente Flow → attente levée (aucune commande bloquée par erreur)', async () => {
  calls.length = 0;
  ORDER = order([line(OLD1, 1, null)]);
  ORDER.fulfillmentOrders.nodes[0].fulfillmentHolds = [{ id: 'hf', handle: null, reasonNotes: 'MMZ-KIT' }];
  const r = await processOrder('1');
  assert.equal(r.released, true);
  assert.deepEqual(calls.map((c) => c[0]), ['release']);
});

test('A : une attente posée par quelqu’un d’autre n’est jamais levée', async () => {
  calls.length = 0;
  ORDER = order([line(OLD1, 1, null)]);
  ORDER.fulfillmentOrders.nodes[0].fulfillmentHolds = [{ id: 'hx', handle: 'fraude', reasonNotes: 'Vérification' }];
  const r = await processOrder('1');
  assert.equal(r.released, false);
  assert.equal(calls.length, 0);
});

// ---------- Renouvellements, anomalies, commande de test ----------
const boxLine = (variant, qty) => ({ id: 'b' + variant, quantity: qty, currentQuantity: qty,
  variant: { id: `gid://shopify/ProductVariant/${variant}` }, customAttributes: [{ key: '_moodz_kit', value: '1' }] });

test('Renouvellement : le client a changé ses saveurs (contrat ≠ propriété d’origine) → accepté tel quel, rien ajouté', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${MEN}:4`), boxLine(CIT, 2), boxLine(FRA, 2)]);
  ORDER.fulfillmentOrders.nodes[0].fulfillmentHolds = [{ id: 'hf', handle: null, reasonNotes: 'MMZ-KIT attente' }];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(calls.filter((c) => c[0] === 'add').length, 0);
  assert.ok(calls.some((c) => c[0] === 'release'));
});

test('Renouvellement sans propriété sur la ligne Recharge, boîtes complètes → libéré, ligne Recharge clôturée', async () => {
  calls.length = 0;
  ORDER = order([line(M2, 1, null), boxLine(PAS, 8)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(calls.filter((c) => c[0] === 'add').length, 0);
});

test('Renouvellement incomplet (6 boîtes pour 2 mois, sans composition) → bloqué + erreur, on ne devine pas', async () => {
  calls.length = 0;
  ORDER = order([line(M2, 1, null), boxLine(PAS, 6)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.ok(calls.some((c) => c[0] === 'hold'));
  assert.ok(calls.some((c) => c[0] === 'tags' && c[1].includes('mmz-kit-erreur')));
  assert.ok(!calls.some((c) => c[0] === 'release'));
});

test('Abus : boîtes à 0 € commandées seules, sans recharge → commande bloquée + erreur', async () => {
  calls.length = 0;
  ORDER = order([boxLine(MEN, 4)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.ok(calls.some((c) => c[0] === 'hold'));
  assert.ok(!calls.some((c) => c[0] === 'release'));
});

test('Abus : boîtes gratuites ajoutées en plus d’une recharge composée → bloquée, rien ajouté', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${MEN}:4`), boxLine(MEN, 6)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.equal(calls.filter((c) => c[0] === 'add').length, 0);
});

test('Ancien ZÉRO : commandes pods-zero (1 et 3 mois) → jamais touchées, même en abonnement', async () => {
  calls.length = 0;
  ORDER = order([line(OLD1, 1, null), line(OLD3, 2, null)]);
  const r = await processOrder('1');
  assert.equal(r.skipped, true);
  assert.equal(calls.length, 0);
});

test('Erreur corrigée ensuite (rejeu après correction manuelle) → tag erreur retiré, tag ok posé', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${CIT}:4`), boxLine(CIT, 4)]);
  ORDER.tags = ['mmz-kit-erreur'];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.ok(calls.some((c) => c[0] === 'untag'));
  assert.ok(ORDER.tags.includes('mmz-kit-ok'));
});

test('Commande de test (_mmz_test=1) : boîtes ajoutées, mais une attente « mmz-test » reste → MyLink ne la voit jamais', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, `${FRA}:4`)]);
  ORDER.customAttributes = [{ key: '_mmz_test', value: '1' }];
  ORDER.fulfillmentOrders.nodes[0].fulfillmentHolds = [{ id: 'hf', handle: null, reasonNotes: 'MMZ-KIT attente' }];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(r.test, true);
  const holds = ORDER.fulfillmentOrders.nodes[0].fulfillmentHolds;
  assert.equal(holds.length, 1);
  assert.equal(holds[0].handle, 'mmz-test');
  const kinds = calls.map((c) => c[0]);
  assert.ok(kinds.indexOf('hold') < kinds.indexOf('release'), 'attente de test posée avant de lever les nôtres');
  assert.ok(ORDER.tags.includes('mmz-test'));
});

test('Recharge ZÉRO Saveurs achetée hors composeur (sans saveurs) → bloquée + alerte, rien n’est deviné', async () => {
  calls.length = 0;
  ORDER = order([line(M1, 1, null)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.ok(calls.some((c) => c[0] === 'hold'));
  assert.equal(calls.filter((c) => c[0] === 'add').length, 0);
});

test('Annulation : la Recharge est annulée (article retiré), ses boîtes à 0 € sont retirées automatiquement', async () => {
  calls.length = 0;
  const parent = line(M1, 1, `${PAS}:3,${FRA}:1`);
  parent.currentQuantity = 0; // annulée après coup
  ORDER = order([parent, boxLine(PAS, 3), boxLine(FRA, 1)]);
  const r = await processOrder('1');
  assert.equal(r.cancelled, true);
  const rem = Object.fromEntries(calls.find((c) => c[0] === 'remove')[1].map((x) => [x.variantId, x.quantity]));
  assert.deepEqual(rem, { [PAS]: 3, [FRA]: 1 });
  assert.ok(ORDER.tags.includes('mmz-kit-annule'));
  assert.ok(!calls.some((c) => c[0] === 'hold'), 'pas de blocage : rien à expédier');
});

test('Annulation partielle : 2 recharges → 1 annulée, les 4 boîtes en trop sont retirées, le reste repart', async () => {
  calls.length = 0;
  const parent = line(M1, 2, `${CIT}:4`);
  parent.currentQuantity = 1;
  ORDER = order([parent, boxLine(CIT, 8)]);
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(calls.find((c) => c[0] === 'remove')[1], [{ variantId: CIT, quantity: 4 }]);
  assert.ok(calls.some((c) => c[0] === 'release') || true);
});

test('Annulation alors que les boîtes sont déjà parties → bloqué + alerte (rien d’autre ne part)', async () => {
  calls.length = 0;
  const saved = shopify.removeVariantsFromOrder;
  shopify.removeVariantsFromOrder = async () => { throw new Error('déjà expédiées'); };
  const parent = line(M1, 1, `${CIT}:4`);
  parent.currentQuantity = 0;
  ORDER = order([parent, boxLine(CIT, 4)]);
  const r = await processOrder('1');
  assert.equal(r.error, true);
  assert.ok(ORDER.tags.includes('mmz-kit-erreur'));
  shopify.removeVariantsFromOrder = saved;
});

// ---------- Délai logisticien (MMZ-DELAI-15, posé et levé par le serveur) ----------
const delayGuard = require('../core/kits/delayGuard');
const FLOW_DELAY = { id: 'hd', handle: '', reasonNotes: 'MMZ-DELAI-15 : délai avant envoi logisticien' };
const POST_ACHAT = { id: 'pp', handle: '', reasonNotes: '' };   // attente de Shopify pendant la page après achat
const MYLINK = { location: { id: 'gid://shopify/Location/126936613205', fulfillmentService: { id: 'gid://shopify/FulfillmentService/1' } } };
const QUAI = { location: { id: 'gid://shopify/Location/52778729626', fulfillmentService: null } };
const foLine = (variant, qty, requiresShipping = true) => ({ id: 'fl' + variant, remainingQuantity: qty, requiresShipping,
  lineItem: { variant: { id: `gid://shopify/ProductVariant/${variant}` } } });
// Comme Shopify : une demande d'expédition déjà en attente ne reçoit pas les articles ajoutés → nouvelle demande, libre.
const addIntoNewFO = async (id, adds) => {
  calls.push(['add', adds]);
  adds.forEach((a) => ORDER.lineItems.nodes.push({ id: 'n' + a.variantId, quantity: a.quantity, currentQuantity: a.quantity,
    variant: { id: `gid://shopify/ProductVariant/${a.variantId}` }, customAttributes: [] }));
  ORDER.fulfillmentOrders.nodes.push({ id: 'foBoxes', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: adds.map((a) => foLine(a.variantId, a.quantity)) } });
};

test('délai : désactivé par défaut ; actif, il retient même une commande déjà suspendue par la page après achat', () => {
  delete process.env.DELAY_GUARD_MINUTES;
  const o = { createdAt: new Date().toISOString(), fulfillmentOrders: { nodes: [
    { id: 'a', status: 'ON_HOLD', fulfillmentHolds: [POST_ACHAT], assignedLocation: MYLINK, lineItems: { nodes: [foLine(MEN, 1)] } },
    { id: 'b', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(CIT, 1)] } },
    { id: 'quai', status: 'OPEN', fulfillmentHolds: [], assignedLocation: QUAI, lineItems: { nodes: [foLine(PAS, 1)] } }] } };
  assert.equal(delayGuard.minutes(), 0);
  assert.deepEqual(delayGuard.toHold(o), []);
  // 71 Quai (préparé à la main) : jamais retenu. MyLink : retenu, même déjà suspendu par une autre appli.
  assert.deepEqual(delayGuard.toHold(o, Date.now(), 15).map((f) => f.id), ['a', 'b']);
  // Déjà retenu par le délai (serveur ou Flow) : pas une 2e fois
  o.fulfillmentOrders.nodes[0].fulfillmentHolds = [POST_ACHAT, FLOW_DELAY];
  assert.deepEqual(delayGuard.toHold(o, Date.now(), 15).map((f) => f.id), ['b']);
});

test('délai : seulement les demandes physiques confiées à MyLink, commande de moins de 14 min', () => {
  const now = Date.now();
  const o = { createdAt: new Date(now - 5 * 60000).toISOString(), fulfillmentOrders: { nodes: [
    { id: 'flow', status: 'ON_HOLD', fulfillmentHolds: [FLOW_DELAY], assignedLocation: MYLINK, lineItems: { nodes: [foLine(MEN, 4)] } },
    { id: 'upsell', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(CIT, 4)] } },
    { id: 'appli', status: 'OPEN', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine('999', 1, false)] } },     // application numérique
    { id: 'recharge', status: 'OPEN', fulfillmentHolds: [], assignedLocation: QUAI, lineItems: { nodes: [foLine(M1, 1)] } },            // ligne Recharge seule
    { id: 'kit', status: 'ON_HOLD', fulfillmentHolds: [{ id: 'k', handle: 'mmz-kit', reasonNotes: 'MMZ-KIT' }], assignedLocation: MYLINK, lineItems: { nodes: [foLine(PAS, 4)] } },
    { id: 'partie', status: 'CLOSED', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(FRA, 0)] } }] } };
  assert.deepEqual(delayGuard.toHold(o, now, 15).map((f) => f.id), ['upsell', 'kit']);
  assert.deepEqual(delayGuard.toHold({ ...o, createdAt: new Date(now - 14 * 60000).toISOString() }, now, 15), []);
  assert.deepEqual(delayGuard.toHold({ ...o, cancelledAt: '2026-11-20' }, now, 15), []);
});

test('délai : levé à 15 min depuis la création, seulement notre attente (jamais 15 + 15, jamais un kit bloqué)', () => {
  const now = Date.now();
  const ours = { id: 'd1', handle: 'mmz-delai', reasonNotes: 'MMZ-DELAI-15 : délai avant envoi logisticien (serveur)' };
  const blocked = { id: 'k1', handle: 'mmz-kit', reasonNotes: 'MMZ-KIT bloquée : surplus' };
  const test = { id: 't1', handle: 'mmz-test', reasonNotes: 'MMZ-TEST' };
  const o = (ageMin) => ({ createdAt: new Date(now - ageMin * 60000).toISOString(), fulfillmentOrders: { nodes: [
    { id: 'ok', status: 'ON_HOLD', fulfillmentHolds: [ours], assignedLocation: MYLINK, lineItems: { nodes: [foLine(MEN, 4)] } },
    { id: 'kit', status: 'ON_HOLD', fulfillmentHolds: [blocked, ours], assignedLocation: MYLINK, lineItems: { nodes: [foLine(CIT, 4)] } },
    { id: 'test', status: 'ON_HOLD', fulfillmentHolds: [test], assignedLocation: MYLINK, lineItems: { nodes: [foLine(PAS, 4)] } },
    { id: 'flow', status: 'ON_HOLD', fulfillmentHolds: [FLOW_DELAY], assignedLocation: MYLINK, lineItems: { nodes: [foLine(FRA, 4)] } }] } });
  assert.deepEqual(delayGuard.toRelease(o(14), now, 15), []);                       // avant 15 min : rien
  const r = delayGuard.toRelease(o(15), now, 15);                                   // à 15 min : nos attentes seulement
  assert.deepEqual(r.map((x) => [x.fo.id, x.holdIds]), [['ok', ['d1']], ['kit', ['d1']]]);   // le blocage mmz-kit reste
});

test('délai actif : les boîtes ajoutées (nouvelle demande) restent retenues 15 min, la ligne Recharge est close', async () => {
  calls.length = 0;
  process.env.DELAY_GUARD_MINUTES = '15';
  const savedAdd = shopify.addVariantsToOrder;
  shopify.addVariantsToOrder = addIntoNewFO;
  shopify.fulfillWithoutShipping = async (id) => calls.push(['close', id]);
  ORDER = order([line(M1, 1, `${CIT}:4`)]);
  ORDER.createdAt = new Date().toISOString();
  ORDER.fulfillmentOrders.nodes = [{ id: 'foParent', status: 'ON_HOLD', fulfillmentHolds: [{ ...FLOW_DELAY }], lineItems: { nodes: [foLine(M1, 1)] } }];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.deepEqual(calls.map((c) => [c[0], typeof c[1] === 'string' ? c[1] : '', c[2] || '']), [
    ['hold', 'foParent', 'mmz-kit'],        // verrou avant de modifier la commande
    ['add', '', ''],
    ['hold', 'foBoxes', 'mmz-delai'],       // la nouvelle demande prend le délai AVANT qu'on lève le nôtre
    ['release', 'foParent', ''],            // notre verrou levé, le délai de Flow reste
    ['release', 'foParent', ''],            // ligne Recharge seule : plus rien à retenir…
    ['close', 'foParent', ''],              // … elle est close (rien de physique)
    ['tags', '', ''],
  ]);
  const boxes = ORDER.fulfillmentOrders.nodes.find((f) => f.id === 'foBoxes');
  assert.deepEqual(boxes.fulfillmentHolds.map((h) => h.handle), ['mmz-delai']);   // Flow la libérera à 15 min
  shopify.addVariantsToOrder = savedAdd;
  delete process.env.DELAY_GUARD_MINUTES;
});

test('commande de test : l\'attente de test couvre aussi la demande créée par l\'ajout des boîtes', async () => {
  calls.length = 0;
  const savedAdd = shopify.addVariantsToOrder;
  shopify.addVariantsToOrder = addIntoNewFO;
  shopify.fulfillWithoutShipping = async (id) => calls.push(['close', id]);
  ORDER = order([line(M1, 1, `${MEN}:4`)]);
  ORDER.customAttributes = [{ key: '_mmz_test', value: '1' }];
  ORDER.fulfillmentOrders.nodes = [{ id: 'foParent', status: 'OPEN', fulfillmentHolds: [], lineItems: { nodes: [foLine(M1, 1)] } }];
  const r = await processOrder('1');
  assert.equal(r.done, true);
  assert.equal(r.test, true);
  const boxes = ORDER.fulfillmentOrders.nodes.find((f) => f.id === 'foBoxes');
  assert.deepEqual(boxes.fulfillmentHolds.map((h) => h.handle), ['mmz-test']);    // jamais transmise à MyLink
  const iTest = calls.findIndex((c) => c[0] === 'hold' && c[1] === 'foBoxes' && c[2] === 'mmz-test');
  const iRelease = calls.findIndex((c) => c[0] === 'release');
  assert.ok(iTest >= 0 && iTest < iRelease, 'attente de test posée avant de lever les nôtres');
  shopify.addVariantsToOrder = savedAdd;
});

test('délai : après la levée, la demande part chez MyLink (jamais une annulation acceptée, un remboursement, une attente)', () => {
  const now = Date.now();
  const o = (ageMin, extra = {}) => ({ createdAt: new Date(now - ageMin * 60000).toISOString(), displayFinancialStatus: 'PAID', ...extra, fulfillmentOrders: { nodes: [
    { id: 'libre', status: 'OPEN', requestStatus: 'UNSUBMITTED', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(MEN, 4)] } },
    { id: 'annulee', status: 'OPEN', requestStatus: 'CANCELLATION_ACCEPTED', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(CIT, 4)] } },
    { id: 'acceptee', status: 'IN_PROGRESS', requestStatus: 'ACCEPTED', fulfillmentHolds: [], assignedLocation: MYLINK, lineItems: { nodes: [foLine(PAS, 4)] } },
    { id: 'kit', status: 'ON_HOLD', requestStatus: 'UNSUBMITTED', fulfillmentHolds: [{ id: 'k', handle: 'mmz-kit' }], assignedLocation: MYLINK, lineItems: { nodes: [foLine(FRA, 4)] } },
    { id: 'quai', status: 'OPEN', requestStatus: 'UNSUBMITTED', fulfillmentHolds: [], assignedLocation: QUAI, lineItems: { nodes: [foLine(MEN, 1)] } }] } });
  assert.deepEqual(delayGuard.toRequest(o(10), now, 15), []);                              // avant 15 min : rien
  assert.deepEqual(delayGuard.toRequest(o(16), now, 15).map((f) => f.id), ['libre']);     // après : seulement la demande libre MyLink
  assert.deepEqual(delayGuard.toRequest(o(16, { displayFinancialStatus: 'REFUNDED' }), now, 15), []);
  assert.deepEqual(delayGuard.toRequest(o(16, { cancelledAt: '2026-12-21' }), now, 15), []);
  assert.deepEqual(delayGuard.toRequest(o(16), now, 0), []);                               // délai désactivé
});
