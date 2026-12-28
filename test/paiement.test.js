// Ajout après achat non payé : jamais envoyé à MyLink. Shopify est simulé (aucun réseau).
// Cas réels reproduits : MM#6229009 (24/12, ajout jamais payé, expédié par MyLink), MM#6228889 (22/12, payé 3 h
// après), #6226149 (17/11, ajout retiré par Aftersell au bout de 65 min).
process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
process.env.SHOPIFY_KITS_ACCESS_TOKEN = 'x';
process.env.DELAY_GUARD_MINUTES = '15';
process.env.SHIPPING_CLEANUP = 'off';   // le mode unique de livraison a ses propres tests (mode-unique.test.js)

const test = require('node:test');
const assert = require('node:assert/strict');

const shopify = require('../core/kits/shopify');
const delayGuard = require('../core/kits/delayGuard');
const { pickUnpaidAddons, removeUnpaidAddons } = require('../core/kits/unpaidAddons');

delayGuard._pause.ms = 0;

const MYLINK = { location: { id: 'gid://shopify/Location/126936613205', fulfillmentService: { id: 'gid://shopify/FulfillmentService/1' } } };
const QUAI = { location: { id: 'gid://shopify/Location/52778729626', fulfillmentService: null } };
const MIN = 60000;
const HOUR = 60 * MIN;
const now = Date.parse('2026-12-25T12:00:00Z');

const fo = (id, extra = {}) => ({ id, status: 'OPEN', requestStatus: 'UNSUBMITTED', fulfillmentHolds: [], assignedLocation: MYLINK,
  lineItems: { nodes: [{ id: 'fl1', remainingQuantity: 1, requiresShipping: true, lineItem: { variant: { id: 'gid://shopify/ProductVariant/1' } } }] }, ...extra });
const order = (ageMs, extra = {}) => ({ id: 'gid://shopify/Order/9', name: 'MM#9', createdAt: new Date(now - ageMs).toISOString(),
  displayFinancialStatus: 'PAID', tags: [], lineItems: { nodes: [] }, fulfillmentOrders: { nodes: [fo('libre')] }, ...extra });

// ---------- Envoi à MyLink ----------

test('partiellement payée : jamais envoyée à MyLink ; payée : part comme avant', () => {
  assert.deepEqual(delayGuard.toRequest(order(16 * MIN, { displayFinancialStatus: 'PARTIALLY_PAID' }), now, 15), []);
  assert.deepEqual(delayGuard.toRequest(order(16 * MIN), now, 15).map((f) => f.id), ['libre']);
  assert.deepEqual(delayGuard.toRequest(order(16 * MIN, { displayFinancialStatus: 'PENDING' }), now, 15).map((f) => f.id), ['libre'], 'autres statuts inchangés');
});

test('attente de paiement : seulement une commande qui partirait si elle était payée', () => {
  const pp = (age, extra = {}) => order(age, { displayFinancialStatus: 'PARTIALLY_PAID', ...extra });
  assert.equal(delayGuard.waitsForPayment(pp(16 * MIN), now, 15), true);
  assert.equal(delayGuard.waitsForPayment(pp(10 * MIN), now, 15), false, 'avant 15 min : c\'est le délai qui retient');
  assert.equal(delayGuard.waitsForPayment(order(16 * MIN), now, 15), false, 'payée');
  assert.equal(delayGuard.waitsForPayment(pp(16 * MIN, { fulfillmentOrders: { nodes: [fo('quai', { assignedLocation: QUAI })] } }), now, 15), false, '71 Quai');
  assert.equal(delayGuard.waitsForPayment(pp(16 * MIN, { fulfillmentOrders: { nodes: [fo('main', { status: 'ON_HOLD', fulfillmentHolds: [{ id: 'h', handle: '' }] })] } }), now, 15), false, 'attente posée à la main');
  assert.equal(delayGuard.waitsForPayment(pp(16 * MIN, { fulfillmentOrders: { nodes: [fo('ok', { status: 'IN_PROGRESS', requestStatus: 'ACCEPTED' })] } }), now, 15), false, 'déjà chez MyLink');
});

test('après 24 h : seulement pour une commande que le serveur a lui-même retenue (anyAge)', () => {
  assert.deepEqual(delayGuard.toRequest(order(25 * HOUR), now, 15), []);
  assert.deepEqual(delayGuard.toRequest(order(25 * HOUR), now, 15, { anyAge: true }).map((f) => f.id), ['libre']);
});

const calls = [];
let ORDER;
shopify.getOrder = async () => JSON.parse(JSON.stringify(ORDER));
shopify.addTags = async (id, tags) => { calls.push(['tags', tags.join(',')]); ORDER.tags.push(...tags); };
shopify.submitFulfillmentRequest = async (id) => { calls.push(['submit', id]); const f = ORDER.fulfillmentOrders.nodes.find((x) => x.id === id); f.requestStatus = 'SUBMITTED'; };

test('MM#6229009 rejouée : à 15 min la commande est marquée et attend ; payée (ou ajout retiré par Aftersell), elle part', async () => {
  calls.length = 0;
  ORDER = order(15 * MIN + 20000, { displayFinancialStatus: 'PARTIALLY_PAID' });
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now), 0);
  assert.deepEqual(calls, [['tags', 'mmz-attente-paiement']], 'rien envoyé, tag posé');
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now), 0);
  assert.equal(calls.length, 1, 'tag posé une seule fois');
  ORDER.displayFinancialStatus = 'PAID';                                  // Aftersell retire l'ajout à 65 min
  assert.equal(await delayGuard.requestDue(await shopify.getOrder(), now + 50 * MIN), 1);
  assert.deepEqual(calls.at(-1), ['submit', 'libre']);
});

// ---------- Filet de 24 h ----------

const ADDON = {   // MM#6229009 : pack payé 74,90 € + ajout Aftersell 14,90 € jamais payé
  id: 'gid://shopify/Order/9', name: 'MM#6229009', displayFinancialStatus: 'PARTIALLY_PAID',
  totalOutstandingSet: { shopMoney: { amount: '14.9' } },
  lineItems: { nodes: [
    { id: 'gid://shopify/LineItem/1', sku: 'PACK-ZERO-MIX-12', currentQuantity: 1, unfulfilledQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/1' } },
    { id: 'gid://shopify/LineItem/2', sku: 'SEM-RIT-BN-03', currentQuantity: 1, unfulfilledQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/2' } },
  ] },
  agreements: { nodes: [
    { reason: 'ORDER', app: { title: 'Boutique en ligne' }, sales: { nodes: [
      { actionType: 'ORDER', lineType: 'PRODUCT', quantity: 1, totalAmount: { shopMoney: { amount: '74.9' } }, lineItem: { id: 'gid://shopify/LineItem/1' } }] } },
    { reason: 'ORDER_EDIT', app: { title: 'Aftersell' }, sales: { nodes: [
      { actionType: 'ORDER', lineType: 'PRODUCT', quantity: 1, totalAmount: { shopMoney: { amount: '14.9' } }, lineItem: { id: 'gid://shopify/LineItem/2' } }] } },
  ] },
};
const clone = (x) => JSON.parse(JSON.stringify(x));
const sale = (line, qty, amount, type = 'ORDER') => ({ actionType: type, lineType: 'PRODUCT', quantity: qty, totalAmount: { shopMoney: { amount } }, lineItem: { id: line } });

test('ajout impayé : retrouvé seulement s\'il explique exactement le reste à payer', () => {
  assert.deepEqual(pickUnpaidAddons(ADDON).lines.map((l) => l.sku), ['SEM-RIT-BN-03']);
  assert.equal(pickUnpaidAddons({ ...clone(ADDON), totalOutstandingSet: { shopMoney: { amount: '0.0' } } }).reason, 'rien_a_payer');
  const autre = clone(ADDON); autre.totalOutstandingSet.shopMoney.amount = '10.0';
  assert.equal(pickUnpaidAddons(autre).reason, 'montant_different', 'reste à payer qui ne vient pas de l\'ajout : on ne touche à rien');
  const expedie = clone(ADDON); expedie.lineItems.nodes[1].unfulfilledQuantity = 0;
  assert.equal(pickUnpaidAddons(expedie).reason, 'aucun_ajout_aftersell', 'déjà expédié');
  // #6226149 : Aftersell a déjà retiré son ajout (vente puis retour) → plus rien à retirer
  const retire = clone(ADDON); retire.agreements.nodes.push({ reason: 'ORDER_EDIT', app: { title: 'Aftersell' }, sales: { nodes: [sale('gid://shopify/LineItem/2', -1, '-14.9', 'RETURN')] } });
  retire.lineItems.nodes[1].currentQuantity = 0;
  assert.equal(pickUnpaidAddons(retire).lines.length, 0);
  // boîtes ajoutées à 0 € par notre serveur : jamais prises pour un ajout après achat
  const kit = clone(ADDON); kit.agreements.nodes[1].app.title = 'MyMOODz Recharges';
  assert.equal(pickUnpaidAddons(kit).reason, 'aucun_ajout_aftersell');
});

test('deux ajouts, l\'un payé (49,90 €) et l\'autre non (14,90 €) : seul l\'impayé est retiré ; égalité de montants : à vérifier', () => {
  const deux = clone(ADDON);
  deux.lineItems.nodes.push({ id: 'gid://shopify/LineItem/3', sku: 'POD-RIT-MIX-12', currentQuantity: 1, unfulfilledQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/3' } });
  deux.agreements.nodes.push({ reason: 'ORDER_EDIT', app: { title: 'Aftersell' }, sales: { nodes: [sale('gid://shopify/LineItem/3', 1, '49.9')] } });
  assert.deepEqual(pickUnpaidAddons(deux).lines.map((l) => l.sku), ['SEM-RIT-BN-03']);
  const egal = clone(deux); egal.agreements.nodes[2].sales.nodes[0].totalAmount.shopMoney.amount = '14.9';
  assert.equal(pickUnpaidAddons(egal).reason, 'ambigu');
});

function fakeEdit(data, { calcId = 'gid://shopify/CalculatedLineItem/2' } = {}) {
  const ops = [];
  shopify.graphql = async (q, v) => {
    if (q.includes('query UnpaidAddons')) { ops.push(['lecture']); return { order: clone(data) }; }
    if (q.includes('orderEditBegin')) {
      ops.push(['begin']);
      return { orderEditBegin: { userErrors: [], calculatedOrder: { id: 'gid://shopify/CalculatedOrder/1', lineItems: { nodes: [
        { id: 'gid://shopify/CalculatedLineItem/1', sku: 'PACK-ZERO-MIX-12', quantity: 1, editableQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/1' } },
        { id: calcId, sku: 'SEM-RIT-BN-03', quantity: 1, editableQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/2' } },
      ] } } } };
    }
    if (q.includes('orderEditSetQuantity')) { ops.push(['qte0', v.lineItemId]); return { orderEditSetQuantity: { userErrors: [], calculatedLineItem: { id: v.lineItemId } } }; }
    if (q.includes('orderEditCommit')) { ops.push(['commit', v.note]); return { orderEditCommit: { userErrors: [], order: { id: data.id } } }; }
    throw new Error('requête inattendue');
  };
  return ops;
}

test('retrait : la ligne de l\'ajout passe à 0 (remise en stock), client non prévenu, note pour l\'équipe', async () => {
  const ops = fakeEdit(ADDON);
  const r = await removeUnpaidAddons('9');
  assert.deepEqual(r, { removed: true, lines: ['SEM-RIT-BN-03'] });
  assert.deepEqual(ops.slice(0, 3), [['lecture'], ['begin'], ['qte0', 'gid://shopify/CalculatedLineItem/2']]);
  assert.match(ops[3][1], /non payé au bout de 24 h/);
  // ligne introuvable dans l'édition : rien n'est modifié
  const ops2 = fakeEdit(ADDON, { calcId: 'gid://shopify/CalculatedLineItem/99' });
  const v = (await removeUnpaidAddons('9'));
  assert.equal(v.removed, true, 'retrouvée quand même par la variante (une seule ligne identique)');
  assert.equal(ops2.filter((o) => o[0] === 'qte0').length, 1);
});

test('filet de 24 h : avant, la commande attend ; après, l\'ajout est retiré puis le reste part chez MyLink', async () => {
  calls.length = 0;
  ORDER = order(23 * HOUR, { displayFinancialStatus: 'PARTIALLY_PAID', tags: ['mmz-attente-paiement'] });
  const ops = fakeEdit(ADDON);
  assert.deepEqual(await delayGuard.settlePayment('9', now), { attente: true });
  assert.equal(ops.length, 0, 'aucune modification avant 24 h');
  ORDER.createdAt = new Date(now - 25 * HOUR).toISOString();
  const savedRead = shopify.graphql;
  shopify.graphql = async (q, v) => {
    const r = await savedRead(q, v);
    if (q.includes('orderEditCommit')) ORDER.displayFinancialStatus = 'PAID';   // l'ajout retiré, la commande est payée
    return r;
  };
  const r = await delayGuard.settlePayment('9', now);
  assert.deepEqual(r, { envoyees: 1, retire: true });
  assert.deepEqual(calls, [['submit', 'libre']]);
});

test('filet de 24 h : impayée sans ajout qu\'on sait retirer → rien n\'est modifié ni envoyé, marquée « à vérifier »', async () => {
  calls.length = 0;
  ORDER = order(25 * HOUR, { displayFinancialStatus: 'PARTIALLY_PAID', tags: ['mmz-attente-paiement'] });
  const autre = clone(ADDON); autre.totalOutstandingSet.shopMoney.amount = '10.0';
  const ops = fakeEdit(autre);
  assert.deepEqual(await delayGuard.settlePayment('9', now), { aVerifier: 'montant_different' });
  assert.deepEqual(calls, [['tags', 'mmz-paiement-a-verifier']]);
  assert.deepEqual(ops, [['lecture']]);
  await delayGuard.settlePayment('9', now);
  assert.equal(calls.length, 1, 'marquée une seule fois');
});

test('payée après 24 h (serveur endormi la nuit) : elle part quand même ; une attente posée à la main est respectée', async () => {
  calls.length = 0;
  ORDER = order(30 * HOUR, { tags: ['mmz-attente-paiement'] });
  assert.deepEqual(await delayGuard.settlePayment('9', now), { envoyees: 1, retire: false });
  calls.length = 0;
  ORDER = order(30 * HOUR, { displayFinancialStatus: 'PARTIALLY_PAID', tags: ['mmz-attente-paiement'],
    fulfillmentOrders: { nodes: [fo('main', { status: 'ON_HOLD', fulfillmentHolds: [{ id: 'h', handle: '' }] })] } });
  assert.deepEqual(await delayGuard.settlePayment('9', now), { skipped: true });
  assert.deepEqual(calls, []);
});

test('balayage : ne lit que les commandes retenues pour paiement, pas encore expédiées, des 7 derniers jours', async () => {
  let q = '';
  shopify.graphql = async (query, v) => {
    if (query.includes('query Held')) return { orders: { nodes: [] } };
    if (query.includes('query Paiement')) { q = v.q; return { orders: { nodes: [] } }; }
    throw new Error('requête inattendue');
  };
  const r = await delayGuard.sweep(now);
  assert.deepEqual(r.paiements, { envoyees: 0, retraits: 0 });
  assert.equal(q, "tag:'mmz-attente-paiement' status:open fulfillment_status:unshipped created_at:>='2026-12-18T12:00:00Z'");
});
