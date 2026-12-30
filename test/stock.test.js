// Tests du stock calculé à partir des composants MyLink, sans réseau : Shopify est simulé.
const test = require('node:test');
const assert = require('node:assert/strict');

const shopify = require('../core/kits/shopify');
const { buildBundles, masterHandles } = require('../core/stock/bundles');
const { computeTargets, pickMaster, pendingDemand, run, onInventoryWebhook } = require('../core/stock/sync');

test('compositions : les fiches maîtres déclarées sont la Boîte ZÉRO, la Boîte RITUEL et le diffuseur', () => {
  assert.deepEqual(masterHandles(), ['boite-zero', 'boite-rituel', 'diffuseur-essentiel-mymoodz']);
  const B = buildBundles();
  assert.deepEqual(B['PACK-ZERO-MIX-12'].parts.map((p) => [p.sku, p.qty]),
    [['BTE-ZERO-MEN-03', 1], ['BTE-ZERO-CIT-03', 1], ['BTE-ZERO-PAS-03', 1], ['BTE-ZERO-FRA-03', 1], ['DIFF-RECH', 1]]);
  assert.equal(B['POD-ZERO-MIX-12'].parts.some((p) => p.sku === 'DIFF-RECH'), false);   // offre après achat : sans diffuseur
  assert.deepEqual(B['POD-RIT-PF-09'].parts, [{ sku: 'BTE-RIT-PF-03', qty: 3 }]);
  for (const g of ['MEN', 'CIT', 'PAS', 'FRA']) assert.deepEqual(B[`POD-ZERO-${g}-12`].parts, [{ sku: `BTE-ZERO-${g}-03`, qty: 4 }]);   // 1 mois d'une seule saveur : 4 boîtes, sans diffuseur
  assert.equal(B['PACK-BN-09'], undefined);   // ancienne gamme : pas confiée à MyLink
});

test('pack fixe : le composant le plus rare décide (diffuseur compris) ; composant inconnu → on ne touche pas', () => {
  const t = computeTargets(buildBundles(), { 'BTE-ZERO-MEN-03': 10, 'BTE-ZERO-CIT-03': 3, 'BTE-ZERO-PAS-03': 50, 'BTE-ZERO-FRA-03': 50, 'DIFF-RECH': 2 });
  assert.equal(t['PACK-ZERO-MIX-12'], 2);           // 1 boîte de chaque + 1 diffuseur : limité par les 2 diffuseurs
  assert.equal(t['PACK-ZERO-MIX-24'], 1);           // 2 de chaque : 3 Citron → 1 pack
  assert.equal(t['PACK-ZERO-MEN-03'], 2);           // 7 jours : limité par le diffuseur
  assert.equal(t['POD-ZERO-MIX-12'], 3);            // offre après achat 4 saveurs : limitée par le Citron
  assert.equal(t['POD-ZERO-MEN-09'], 3);            // 3 semaines = 3 boîtes Menthe
  assert.equal(t['REC-ZERO-1M'], 28);               // recharge à composer : 113 boîtes / 4
  assert.equal(t['REC-ZERO-3M'], 9);
  assert.equal(t['PACK-RIT-MIX-12'], null);         // boîtes RITUEL inconnues
});

test('plus de Citron : seuls ce qui contient du Citron ferme ; les autres saveurs restent en vente', () => {
  const t = computeTargets(buildBundles(), { 'BTE-ZERO-MEN-03': 20, 'BTE-ZERO-CIT-03': 0, 'BTE-ZERO-PAS-03': 20, 'BTE-ZERO-FRA-03': 20, 'DIFF-RECH': 50 });
  assert.equal(t['PACK-ZERO-CIT-03'], 0);
  assert.equal(t['POD-ZERO-CIT-09'], 0);
  assert.equal(t['POD-ZERO-CIT-12'], 0);           // 1 mois de Citron : fermé, les trois autres restent
  assert.equal(t['POD-ZERO-MEN-12'], 5);           // 20 boîtes / 4
  assert.equal(t['PACK-ZERO-MEN-03'], 20);
  assert.equal(t['POD-ZERO-MEN-09'], 6);
  assert.equal(t['PACK-ZERO-MIX-12'], 0);           // le mélange des 4 a besoin d'un Citron
  assert.equal(t['POD-ZERO-MIX-12'], 0);
  assert.equal(t['REC-ZERO-1M'], 15);               // recharge : 60 boîtes restantes / 4, le composeur grise le Citron
});

test('stock négatif ou nul → 0, jamais négatif', () => {
  const t = computeTargets({ X: { type: 'fixed', parts: [{ sku: 'A', qty: 4 }] } }, { A: -12 });
  assert.equal(t.X, 0);
});

test('fiche maître : celle du produit maître, même si d\'autres fiches portent le même SKU', () => {
  const v = (id, handle, tracked = true) => ({ id, product: { handle }, inventoryItem: { tracked } });
  const masters = ['boite-zero'];
  assert.equal(pickMaster([v('a', 'recharge-zero-a-la-semaine'), v('b', 'boite-zero'), v('c', 'cadeau', false)], masters).master.id, 'b');
  assert.equal(pickMaster([v('a', 'autre')], masters).master.id, 'a');                       // seule fiche suivie
  assert.match(pickMaster([v('a', 'x'), v('b', 'y')], masters).error, /aucune déclarée maître/);
  assert.equal(pickMaster([v('a', 'boite-zero', false)], masters).error, 'non suivi');
  assert.equal(pickMaster([], masters).error, 'introuvable');
});

test('en attente : packs décomposés, miroirs 1 pour 1, lignes maîtres et recharge à composer ignorées', () => {
  const bundles = buildBundles();
  const masterVariantIds = new Set(['gid://shopify/ProductVariant/M-MEN']);
  const componentOfSku = { 'BTE-ZERO-MEN-03': 'BTE-ZERO-MEN-03', 'DIFF-RECH': 'DIFF-RECH' };
  const li = (sku, q, vid, cur = q) => ({ sku, unfulfilledQuantity: q, currentQuantity: cur, variant: { id: `gid://shopify/ProductVariant/${vid}` } });
  const orders = [{ lineItems: { nodes: [
    li('PACK-ZERO-MIX-12', 2, 'P1'),          // 2 packs : 2 boîtes de chaque + 2 diffuseurs
    li('BTE-ZERO-MEN-03', 3, 'ALIAS'),        // recharge 1 semaine : 3 boîtes Menthe
    li('BTE-ZERO-MEN-03', 4, 'M-MEN'),        // boîtes du composeur sur la fiche maître : déjà déduites par Shopify
    li('REC-ZERO-1M', 1, 'R1'),               // ligne payante de la recharge : ses boîtes ont leurs lignes
    li('POD-ZERO-MEN-09', 1, 'P9', 0),        // ligne retirée de la commande
    li('PACK-ZERO-12', 1, 'OLD'),             // ancienne gamme : inconnue ici
    li(null, 1, 'X'),                         // produit sans SKU
  ] } }];
  const d = pendingDemand(orders, { bundles, masterVariantIds, componentOfSku });
  assert.deepEqual(d, { 'BTE-ZERO-MEN-03': 5, 'BTE-ZERO-CIT-03': 2, 'BTE-ZERO-PAS-03': 2, 'BTE-ZERO-FRA-03': 2, 'DIFF-RECH': 2 });
});

// ---------- Synchro complète, Shopify simulé ----------
const LOC = 'gid://shopify/Location/9';
const item = (n) => `gid://shopify/InventoryItem/${n}`;
const variant = (id, sku, handle, level, tracked = true, itemN = id) => ({
  id: `gid://shopify/ProductVariant/${id}`, sku, product: { handle },
  inventoryItem: { id: item(itemN), tracked, inventoryLevel: level === null ? null : { quantities: [{ quantity: level }] } },
});
const VARIANTS = [
  // fiches maîtres (MyLink) : 10 de chaque
  variant(1, 'BTE-ZERO-MEN-03', 'boite-zero', 10), variant(2, 'BTE-ZERO-CIT-03', 'boite-zero', 10),
  variant(3, 'BTE-ZERO-PAS-03', 'boite-zero', 10), variant(4, 'BTE-ZERO-FRA-03', 'boite-zero', 10),
  variant(5, 'DIFF-RECH', 'diffuseur-essentiel-mymoodz', 10),
  // miroirs : recharge 1 semaine (suivie) et boîte cadeau (pas encore suivie)
  variant(11, 'BTE-ZERO-MEN-03', 'recharge-zero-a-la-semaine', 3),
  variant(12, 'BTE-ZERO-MEN-03', 'boite-zero-offerte-cadeau-fidelite', 0, false),
  // packs et recharges
  variant(21, 'PACK-ZERO-MIX-12', 'pack-decouverte-zero-les-4-saveurs', 100),
  variant(22, 'PACK-ZERO-MEN-03', 'pack-decouverte-zero-les-4-saveurs', 100),
  variant(23, 'PACK-ZERO-MEN-03', 'pack-decouverte-zero-menthe', 7),       // même SKU sur 2 produits
  variant(24, 'REC-ZERO-1M', 'recharge-zero-saveurs', 0, false),
];
const ORDERS = [
  { id: 'o1', tags: [], customAttributes: [], lineItems: { nodes: [
    { sku: 'PACK-ZERO-MIX-12', currentQuantity: 1, unfulfilledQuantity: 1, variant: { id: 'gid://shopify/ProductVariant/21' } }] } },
  { id: 'o2', tags: [], customAttributes: [], lineItems: { nodes: [
    { sku: 'BTE-ZERO-MEN-03', currentQuantity: 2, unfulfilledQuantity: 2, variant: { id: 'gid://shopify/ProductVariant/11' } },
    { sku: 'BTE-ZERO-MEN-03', currentQuantity: 4, unfulfilledQuantity: 4, variant: { id: 'gid://shopify/ProductVariant/1' } }] } },
  { id: 'o3', tags: ['mmz-test'], customAttributes: [], lineItems: { nodes: [   // commande de test : ne compte pas
    { sku: 'PACK-ZERO-MIX-12', currentQuantity: 5, unfulfilledQuantity: 5, variant: { id: 'gid://shopify/ProductVariant/21' } }] } },
];

function fakeShopify() {
  const log = { writes: [], queries: [], meta: [], mutations: [] };
  shopify.graphql = async (q, v) => {
    if (q.includes('locations')) return { locations: { nodes: [{ id: LOC, name: 'MyLink' }] } };
    if (q.includes('productVariants')) return { productVariants: { pageInfo: { hasNextPage: false }, nodes: VARIANTS } };
    if (q.includes('query Pending')) { log.queries.push(v.q); return { orders: { pageInfo: { hasNextPage: false }, nodes: ORDERS } }; }
    if (q.includes('inventorySetQuantities')) { log.mutations.push(q); log.writes.push(...v.input.quantities); return { inventorySetQuantities: { userErrors: [] } }; }
    if (q.includes('shop { id }')) return { shop: { id: 'gid://shopify/Shop/1' } };
    if (q.includes('metafieldsSet')) { log.meta.push(v.m[0]); return { metafieldsSet: { userErrors: [] } }; }
    throw new Error('requête inattendue');
  };
  return log;
}

test('synchro : maîtres jamais écrits, miroirs recopiés, packs calculés, commandes en attente déduites', async () => {
  delete process.env.STOCK_PENDING;
  const log = fakeShopify();
  const dry = await run({ write: false });
  assert.equal(log.writes.length, 0);
  assert.equal(log.meta.length, 0);
  assert.match(log.queries[0], /status:open AND -fulfillment_status:fulfilled AND created_at:>=\d{4}-\d\d-\d\d AND tag_not:mmz-test/);
  // MyLink : 10 de chaque. En attente : 1 pack 1 mois (1 de chaque + 1 diffuseur), 2 recharges 1 semaine Menthe.
  // Les 4 boîtes Menthe vendues sur la fiche maître sont déjà déduites par Shopify. La commande de test ne compte pas.
  assert.deepEqual(dry.enAttente, { 'BTE-ZERO-MEN-03': 3, 'BTE-ZERO-CIT-03': 1, 'BTE-ZERO-PAS-03': 1, 'BTE-ZERO-FRA-03': 1, 'DIFF-RECH': 1 });
  assert.deepEqual(dry.stockComposants, { 'BTE-ZERO-MEN-03': 7, 'BTE-ZERO-CIT-03': 9, 'BTE-ZERO-PAS-03': 9, 'BTE-ZERO-FRA-03': 9, 'DIFF-RECH': 9 });
  assert.deepEqual(dry.changements.map((c) => [c.type, c.sku, c.handle, c.avant, c.apres]), [
    ['miroir', 'BTE-ZERO-MEN-03', 'recharge-zero-a-la-semaine', 3, 7],
    ['pack', 'PACK-ZERO-MEN-03', 'pack-decouverte-zero-les-4-saveurs', 100, 7],   // l'autre fiche du même SKU est déjà à 7
    ['pack', 'PACK-ZERO-MIX-12', 'pack-decouverte-zero-les-4-saveurs', 100, 7],
  ]);
  assert.ok(dry.ignores.some((x) => x.handle === 'boite-zero-offerte-cadeau-fidelite' && x.raison === 'stock non suivi'));
  assert.ok(dry.ignores.some((x) => x.sku === 'REC-ZERO-1M' && x.raison === 'stock non suivi' && x.cible === 8));
  assert.ok(dry.composantsIntrouvables.includes('BTE-RIT-BN-03'));
  assert.equal(dry.metachamp, 'non écrit (aperçu)');

  const live = await run({ write: true });
  assert.equal(live.ecrits, 3);
  assert.deepEqual(log.writes, [
    { inventoryItemId: item(11), locationId: LOC, quantity: 7, changeFromQuantity: 3 },
    { inventoryItemId: item(22), locationId: LOC, quantity: 7, changeFromQuantity: 100 },
    { inventoryItemId: item(21), locationId: LOC, quantity: 7, changeFromQuantity: 100 },
  ]);
  assert.match(log.mutations[0], /@idempotent\(key: "[0-9a-f-]{36}"\)/);
  assert.ok(!log.writes.some((w) => [1, 2, 3, 4, 5].map(item).includes(w.inventoryItemId)));   // fiches maîtres : jamais
  // Stock par saveur pour le composeur
  assert.equal(log.meta.length, 1);
  assert.equal(log.meta[0].namespace, 'mymoodz');
  assert.equal(log.meta[0].key, 'stock_boites');
  const meta = JSON.parse(log.meta[0].value);
  assert.equal(meta.par_variante['1'], 7);
  assert.equal(meta.par_sku['BTE-ZERO-CIT-03'], 9);
  assert.equal(meta.par_sku['BTE-RIT-BN-03'], null);
  assert.equal(live.metachamp, 'écrit');

  // L'écho de nos propres écritures est ignoré ; un vrai mouvement relance le calcul
  assert.equal(onInventoryWebhook({ inventory_item_id: 21, available: 7 }), 'ignoré (notre écriture)');
  assert.equal(onInventoryWebhook({ inventory_item_id: 21, available: 6 }), 'programmé');
  assert.equal(onInventoryWebhook({ inventory_item_id: 1, available: 40 }), 'programmé');
});

test('synchro : métachamp réécrit seulement s\'il change ; STOCK_PENDING=off ne lit pas les commandes', async () => {
  const log = fakeShopify();
  const again = await run({ write: true });          // même stock qu'au test précédent
  assert.equal(again.metachamp, 'inchangé');
  process.env.STOCK_PENDING = 'off';
  const off = await run({ write: false });
  assert.equal(log.queries.length, 1);                // seulement le run précédent
  assert.deepEqual(off.enAttente, {});
  assert.equal(off.stockComposants['BTE-ZERO-MEN-03'], 10);
  process.env.STOCK_PENDING = 'held';
  await run({ write: false });
  assert.match(log.queries[1], /fulfillment_status:on_hold/);
  delete process.env.STOCK_PENDING;
});

// ── 25/12/2026 : fiche stockée ailleurs que chez MyLink, kit des deux gammes ──
const { levelAndLocation } = require('../core/stock/sync');

test('entrepôt d\'écriture : MyLink si la fiche y est, sinon son seul autre entrepôt, sinon on ne touche pas', () => {
  const OTHER = 'gid://shopify/Location/1';
  const lvl = (id, q) => ({ location: { id }, quantities: [{ quantity: q }] });
  const atMyLink = { inventoryItem: { inventoryLevel: { quantities: [{ quantity: 5 }] }, inventoryLevels: { nodes: [lvl(LOC, 5)] } } };
  assert.deepEqual(levelAndLocation(atMyLink, LOC), { qty: 5, locationId: LOC, geree: false });
  assert.deepEqual(levelAndLocation(atMyLink, LOC, { [LOC]: true }), { qty: 5, locationId: LOC, geree: true });
  const elsewhere = { inventoryItem: { inventoryLevel: null, inventoryLevels: { nodes: [lvl(OTHER, 192)] } } };
  assert.deepEqual(levelAndLocation(elsewhere, LOC, { [LOC]: true }), { qty: 192, locationId: OTHER, geree: false });   // recharge ZÉRO à l'adresse d'origine
  const two = { inventoryItem: { inventoryLevel: null, inventoryLevels: { nodes: [lvl(OTHER, 1), lvl('gid://shopify/Location/2', 3)] } } };
  assert.equal(levelAndLocation(two, LOC), null);
  assert.equal(levelAndLocation({ inventoryItem: { inventoryLevel: null } }, LOC), null);
});

test('kit ZÉRO & RITUEL : 1 boîte de chaque saveur des deux gammes + 1 diffuseur, la plus rare décide', () => {
  const t = computeTargets(buildBundles(), {
    'BTE-ZERO-MEN-03': 2560, 'BTE-ZERO-CIT-03': 2614, 'BTE-ZERO-PAS-03': 2621, 'BTE-ZERO-FRA-03': 2622,
    'BTE-RIT-BN-03': 404, 'BTE-RIT-BE-03': 404, 'BTE-RIT-IC-03': 412, 'BTE-RIT-PF-03': 409, 'DIFF-RECH': 2836 });
  assert.equal(t['KIT-ZERO-RIT-24'], 404);
  assert.equal(t['PACK-ZERO-CHOIX-12'], 2604);   // à composer : 10 417 boîtes / 4, sous les 2 836 diffuseurs
  assert.equal(t['PACK-RIT-BN-12'], 101);
  const t0 = computeTargets(buildBundles(), {
    'BTE-ZERO-MEN-03': 2560, 'BTE-ZERO-CIT-03': 2614, 'BTE-ZERO-PAS-03': 2621, 'BTE-ZERO-FRA-03': 0,
    'BTE-RIT-BN-03': 404, 'BTE-RIT-BE-03': 404, 'BTE-RIT-IC-03': 412, 'BTE-RIT-PF-03': 409, 'DIFF-RECH': 2836 });
  assert.equal(t0['KIT-ZERO-RIT-24'], 0);        // plus de Framboise : le kit ferme
  assert.equal(t0['PACK-ZERO-MIX-12'], 0);       // le pack « 1 de chaque » ferme
  assert.equal(t0['PACK-ZERO-CHOIX-12'], 1948);  // le pack à composer reste ouvert, sans Framboise
  assert.equal(t0['REC-ZERO-1M'], 1948);
  assert.equal(t0['PACK-ZERO-MEN-03'], 2560);    // les autres saveurs restent en vente
});

test('synchro : une fiche rangée à l\'adresse d\'origine est écrite là-bas', async () => {
  const OTHER = 'gid://shopify/Location/1';
  const saved = VARIANTS.slice();
  const rec = VARIANTS.find((v) => v.sku === 'REC-ZERO-1M');
  const idx = VARIANTS.indexOf(rec);
  VARIANTS[idx] = { ...rec, inventoryItem: { id: item(77), tracked: true, inventoryLevel: null,
    inventoryLevels: { nodes: [{ location: { id: OTHER }, quantities: [{ quantity: 192 }] }] } } };
  process.env.STOCK_PENDING = 'off';
  const log = fakeShopify();
  try {
    const r = await run({ write: true });
    const w = log.writes.find((x) => x.inventoryItemId === item(77));
    assert.ok(w, 'la recharge ZÉRO doit être écrite');
    assert.equal(w.locationId, OTHER);
    assert.equal(w.changeFromQuantity, 192);
    assert.ok(r.changements.some((c) => c.sku === 'REC-ZERO-1M' && c.locationId === OTHER));
  } finally {
    VARIANTS.splice(0, VARIANTS.length, ...saved);
    delete process.env.STOCK_PENDING;
  }
});


// ── 25/12/2026 : l'entrepôt MyLink refuse qu'on écrive un nombre → on règle la politique de stock ──
const { wantedPolicy } = require('../core/stock/sync');

test('politique voulue : pack réalisable mais MyLink à 0 → continuer ; composant manquant → rupture', () => {
  assert.deepEqual(wantedPolicy(2560, -24, true), { politique: 'CONTINUE', bloquable: true });   // pack 4 saveurs : MyLink n'écrit pas les kits
  assert.deepEqual(wantedPolicy(0, -24, true), { politique: 'DENY', bloquable: true });          // plus de Framboise : le pack ferme
  assert.deepEqual(wantedPolicy(2604, 2837, true), { politique: 'DENY', bloquable: true });      // pack à composer : MyLink y met le diffuseur, Shopify bloque à 0
  assert.deepEqual(wantedPolicy(0, 12, true), { politique: 'DENY', bloquable: false });          // impossible à bloquer : signalé
  assert.deepEqual(wantedPolicy(2604, 192, false), { politique: 'DENY', bloquable: true });      // entrepôt qu'on gère : nombre écrit, bloque à 0
});

test('synchro, entrepôt géré par MyLink : aucun nombre écrit là-bas, politiques réglées, recharge écrite à l\'adresse d\'origine', async () => {
  const ML = 'gid://shopify/Location/126936613205', QUAI = 'gid://shopify/Location/52778729626';
  const v = (id, sku, handle, qty, policy, at = ML) => ({ id: `gid://shopify/ProductVariant/${id}`, sku, inventoryPolicy: policy,
    product: { id: `gid://shopify/Product/${handle}`, handle },
    inventoryItem: { id: item(id), tracked: true, inventoryLevel: at === ML ? { quantities: [{ quantity: qty }] } : null,
      inventoryLevels: { nodes: [{ location: { id: at, isFulfillmentService: at === ML }, quantities: [{ quantity: qty }] }] } } });
  const stockFra = { n: 2622 };
  const variants = () => [
    v(1, 'BTE-ZERO-MEN-03', 'boite-zero', 2560, 'CONTINUE'), v(2, 'BTE-ZERO-CIT-03', 'boite-zero', 2614, 'CONTINUE'),
    v(3, 'BTE-ZERO-PAS-03', 'boite-zero', 2621, 'CONTINUE'), v(4, 'BTE-ZERO-FRA-03', 'boite-zero', stockFra.n, 'CONTINUE'),
    v(5, 'DIFF-RECH', 'diffuseur-essentiel-mymoodz', 2836, 'CONTINUE'),
    v(21, 'PACK-ZERO-MIX-12', 'pack-decouverte-zero-les-4-saveurs', -24, 'CONTINUE'),
    v(22, 'PACK-ZERO-CHOIX-12', 'pack-decouverte-zero-les-4-saveurs', 2837, 'CONTINUE'),
    v(24, 'REC-ZERO-1M', 'recharge-zero-saveurs', 192, 'CONTINUE', QUAI),
  ];
  const log = { writes: [], pol: [], scopes: ['write_inventory', 'write_products'] };
  shopify.graphql = async (q, vars) => {
    if (q.includes('locations')) return { locations: { nodes: [
      { id: QUAI, name: '71 Quai de la gare', isFulfillmentService: false }, { id: ML, name: 'FR00037', isFulfillmentService: true }] } };
    if (q.includes('currentAppInstallation')) return { currentAppInstallation: { accessScopes: log.scopes.map((handle) => ({ handle })) } };
    if (q.includes('productVariants(')) return { productVariants: { pageInfo: { hasNextPage: false }, nodes: variants() } };
    if (q.includes('inventorySetQuantities')) { log.writes.push(...vars.input.quantities); return { inventorySetQuantities: { userErrors: [] } }; }
    if (q.includes('productVariantsBulkUpdate')) { log.pol.push(...vars.v); return { productVariantsBulkUpdate: { userErrors: [] } }; }
    if (q.includes('shop { id }')) return { shop: { id: 'gid://shopify/Shop/1' } };
    if (q.includes('metafieldsSet')) return { metafieldsSet: { userErrors: [] } };
    throw new Error('requête inattendue : ' + q.slice(0, 60));
  };
  process.env.STOCK_PENDING = 'off';
  process.env.STOCK_LOCATION_ID = '126936613205';
  try {
    const r = await run({ write: true });
    // Rien n'est écrit dans l'entrepôt MyLink ; la recharge (adresse d'origine) reçoit son nombre calculé
    assert.ok(!log.writes.some((w) => w.locationId === ML));
    assert.deepEqual(log.writes, [{ inventoryItemId: item(24), locationId: QUAI, quantity: 2604, changeFromQuantity: 192 }]);
    const pol = Object.fromEntries(log.pol.map((x) => [x.id.split('/').pop(), x.inventoryPolicy]));
    assert.deepEqual(pol, { 22: 'DENY', 24: 'DENY' });          // pack 4 saveurs reste en CONTINUE (réalisable, MyLink à −24)
    assert.ok(!log.pol.some((x) => ['1', '2', '3', '4', '5'].includes(x.id.split('/').pop())));   // boîtes et diffuseur : jamais
    assert.equal(r.nonBloquables.length, 0);

    // Plus de Framboise : le pack « 1 de chaque » passe en rupture, le pack à composer et la recharge restent ouverts
    stockFra.n = 0; log.writes = []; log.pol = [];
    const r2 = await run({ write: true });
    const pol2 = Object.fromEntries(log.pol.map((x) => [x.id.split('/').pop(), x.inventoryPolicy]));
    assert.equal(pol2['21'], 'DENY');
    assert.equal(r2.politiques.find((x) => x.sku === 'PACK-ZERO-MIX-12').cible, 0);
    assert.equal(r2.changements.find((x) => x.sku === 'REC-ZERO-1M').apres, 1948);

    // Droit manquant : rien d'écrit, l'erreur est dite
    log.scopes = ['write_inventory']; log.pol = [];
    const r3 = await run({ write: true });
    assert.equal(log.pol.length, 0);
    assert.ok(r3.erreurs.some((e) => /write_products/.test(e)));
  } finally {
    delete process.env.STOCK_PENDING;
    delete process.env.STOCK_LOCATION_ID;
  }
});

// ── 26/12/2026 : une commande acceptée par MyLink mais pas encore expédiée reste réservée ──
const { remainingToShip } = require('../core/stock/sync');

test('reste à expédier : quantité de la ligne moins ce qui est parti, pas le champ « non traité » de Shopify', () => {
  const l = { id: 'L1', currentQuantity: 2, unfulfilledQuantity: 0 };          // demande acceptée par MyLink : Shopify met 0
  assert.equal(remainingToShip({ fulfillments: [] }, l), 2);
  const partiel = { fulfillments: [{ status: 'SUCCESS', fulfillmentLineItems: { nodes: [{ quantity: 1, lineItem: { id: 'L1' } }] } }] };
  assert.equal(remainingToShip(partiel, l), 1);
  const annule = { fulfillments: [{ status: 'CANCELLED', fulfillmentLineItems: { nodes: [{ quantity: 2, lineItem: { id: 'L1' } }] } }] };
  assert.equal(remainingToShip(annule, l), 2);                                  // expédition annulée : rien n'est parti
  const parti = { fulfillments: [{ status: 'SUCCESS', fulfillmentLineItems: { nodes: [{ quantity: 2, lineItem: { id: 'L1' } }] } }] };
  assert.equal(remainingToShip(parti, l), 0);
  assert.equal(remainingToShip({}, { currentQuantity: 3, unfulfilledQuantity: 1 }), 1);   // ancienne forme (sans détail) : comme avant
  assert.equal(remainingToShip({ fulfillments: [] }, { id: 'L2', currentQuantity: 0, unfulfilledQuantity: 0 }), 0);   // ligne retirée
});

test('packs transmis à MyLink, pas encore expédiés : leurs composants sont déduits', () => {
  const orders = [
    { lineItems: { nodes: [{ id: 'A', sku: 'PACK-ZERO-MIX-12', currentQuantity: 1, unfulfilledQuantity: 0 }] }, fulfillments: [] },
    { lineItems: { nodes: [{ id: 'B', sku: 'PACK-RIT-MIX-12', currentQuantity: 1, unfulfilledQuantity: 0 }] }, fulfillments: [] },
    { lineItems: { nodes: [{ id: 'C', sku: 'PACK-ZERO-MIX-12', currentQuantity: 1, unfulfilledQuantity: 0 }] },
      fulfillments: [{ status: 'SUCCESS', fulfillmentLineItems: { nodes: [{ quantity: 1, lineItem: { id: 'C' } }] } }] },   // déjà parti
  ];
  const d = pendingDemand(orders, { bundles: buildBundles(), masterVariantIds: new Set(), componentOfSku: {} });
  assert.equal(d['BTE-ZERO-MEN-03'], 1);
  assert.equal(d['BTE-RIT-BN-03'], 1);
  assert.equal(d['DIFF-RECH'], 2);
});

test('un nom de SKU qui suit la règle donne exactement la composition déclarée, et rien n’est deviné hors règle', () => {
  const { deduire } = require('../core/stock/bundles');
  const B = buildBundles();
  const trie = (b) => b.parts.map((p) => `${p.sku}x${p.qty}`).sort();
  let n = 0;
  for (const [sku, b] of Object.entries(B)) { const d = deduire(sku); if (!d) continue; n += 1; assert.equal(b.type, 'fixed', sku); assert.deepEqual(trie(d), trie(b), sku); }
  assert.ok(n >= 50, `${n} offres vérifiées`);
  assert.deepEqual(deduire('POD-ZERO-FRA-24').parts, [{ sku: 'BTE-ZERO-FRA-03', qty: 8 }]);          // une offre qui n'existe pas encore
  assert.deepEqual(trie(deduire('PACK-ZERO-MIX-36')), ['BTE-ZERO-CIT-03x3', 'BTE-ZERO-FRA-03x3', 'BTE-ZERO-MEN-03x3', 'BTE-ZERO-PAS-03x3', 'DIFF-RECHx1']);
  assert.deepEqual(deduire('CAD-RIT-BN-03').parts, [{ sku: 'BTE-RIT-BN-03', qty: 1 }]);
  for (const s of ['PACK-ZERO-CHOIX-12', 'REC-ZERO-1M', 'KIT-ZERO-RIT-24', 'POD-ZERO-12', 'PACK-BN-09', 'POD-ZERO-VAN-12', 'POD-ZERO-MEN-10', 'POD-RIT-MIX-09', 'POD-RIT-MEN-12', 'POD-ZERO-MEN-00', '', null]) assert.equal(deduire(s), null, String(s));
});

test('nouvelle offre dans Shopify : reconnue par son nom, une offre hors règle est signalée, une panne ne bloque rien', async (t) => {
  const { nouvellesOffres } = require('../core/stock/sync');
  const vrai = shopify.graphql; t.after(() => { shopify.graphql = vrai; });
  const v = (sku, status = 'UNLISTED', requiresShipping = true) => ({ sku, product: { handle: 'h', status }, inventoryItem: { requiresShipping } });
  shopify.graphql = async () => ({ productVariants: { pageInfo: { hasNextPage: false }, nodes: [v('POD-ZERO-FRA-24'), v('POD-ZERO-MEN-12'), v('KIT-RIT-NOEL-12'), v('PACK-ZERO-NEW-12', 'ARCHIVED'), v('PACK-ZERO-PDF-01', 'ACTIVE', false), v('MODZ')] } });
  const r = await nouvellesOffres(buildBundles());
  assert.deepEqual(Object.keys(r.reconnues), ['POD-ZERO-FRA-24']);   // déjà déclarée : pas touchée
  assert.deepEqual(r.inconnues.map((x) => x.sku), ['KIT-RIT-NOEL-12']);
  shopify.graphql = async () => { throw new Error('réseau'); };
  assert.deepEqual(await nouvellesOffres(buildBundles()), { reconnues: {}, inconnues: [], erreur: 'réseau' });
});
