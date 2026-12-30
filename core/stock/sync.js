// core/stock/sync.js
// Disponibilité de tout ce qui se vend, calculée à partir du stock des composants physiques chez MyLink
// (boîtes ZÉRO, boîtes RITUEL, diffuseur).
//
// Un seul compteur par article physique :
//  - MyLink met à jour le stock de chaque composant sur sa fiche « maître » (produits_maitres dans
//    compositions.json : Boîte ZÉRO, Boîte RITUEL, diffuseur). C'est la source de vérité : ce module
//    n'écrit JAMAIS sur une fiche maître.
//  - Toute autre fiche qui porte le SKU d'un composant (recharge « 1 semaine », boîte cadeau…) est un
//    miroir : on y recopie le stock du composant.
//  - Un pack ou une recharge n'est pas un bundle natif Shopify : son stock = nombre de packs réalisables
//    avec les composants (le plus limitant), écrit sur chaque fiche qui porte ce SKU.
//  - Commandes pas encore expédiées : Shopify ne retire du stock maître que ce qui a été vendu sur la fiche
//    maître elle-même (boîtes ajoutées par le composeur, renouvellements Seal, diffuseur seul). Un pack, une
//    recharge ou un miroir vendu ne touche pas la fiche maître tant que MyLink n'a pas remonté son nouveau
//    stock : on le déduit nous-mêmes (« en attente »), pour ne jamais vendre deux fois la même boîte.
//    Variable STOCK_PENDING : unfulfilled (défaut : toutes les commandes pas encore expédiées),
//    held (seulement celles encore retenues, pas encore transmises à MyLink), off (aucune).
//
// Modes (variable STOCK_SYNC_MODE) :
//   off  (défaut) : rien ne tourne ;
//   dry  : calcule et journalise ce qui serait écrit, n'écrit rien ;
//   live : écrit le stock des fiches suivies en stock, et le stock par saveur lu par le composeur
//          (métachamp boutique mymoodz.stock_boites).
// Fiche non suivie en stock : jamais modifiée (signalée dans le rapport : à activer en même temps que la synchro).
//
// Entrepôt géré par MyLink (25/12/2026) : l'entrepôt de MyLink est un « service d'expédition » qui gère
// lui-même son stock. Shopify refuse qu'une autre appli y écrive une quantité (testé : « emplacement
// introuvable »). Pour une fiche rangée là, on ne touche donc pas au nombre : on règle seulement
// « continuer à vendre en rupture » (politique de stock) :
//   - quelque chose à vendre (cible > 0) et le nombre affiché par MyLink est à 0 ou moins → CONTINUE
//     (sinon Shopify bloquerait un pack pourtant réalisable : MyLink n'écrit pas le stock des kits) ;
//   - cible à 0 (un composant obligatoire manque) → DENY : la fiche passe en rupture ;
//   - MyLink affiche lui-même un nombre positif (fiche liée à un seul article : boîte, diffuseur) → DENY :
//     Shopify suit ce nombre et bloque à 0.
// Fiche rangée dans un entrepôt qu'on gère (ex. la recharge ZÉRO à l'adresse d'origine) : on écrit le
// nombre calculé et on règle DENY, la fiche se bloque seule à 0.

const crypto = require('crypto');
const shopify = require('../kits/shopify');
const { buildBundles, componentSources, masterHandles, deduire } = require('./bundles');

const mode = () => String(process.env.STOCK_SYNC_MODE || 'off').toLowerCase();
const pendingMode = () => {
  const m = String(process.env.STOCK_PENDING || 'unfulfilled').toLowerCase();
  return ['unfulfilled', 'held', 'off'].includes(m) ? m : 'unfulfilled';
};
const PENDING_DAYS = 30;          // commandes plus anciennes : ignorées (déjà parties ou traitées à la main)
const PENDING_MAX_PAGES = 20;     // 20 × 15 commandes ouvertes au plus
const META = { namespace: 'mymoodz', key: 'stock_boites' };
const META_REFRESH_MS = 6 * 3600 * 1000;   // réécrit au moins toutes les 6 h (le composeur ignore une donnée de plus de 24 h)

/** Calcul pur : stock cible par SKU parent. null = un composant est inconnu → on ne touche pas. */
function computeTargets(bundles, stockByComponent) {
  const out = {};
  const poolTarget = (b) => {
    const vals = b.pool.map((c) => stockByComponent[c]);
    return vals.some((v) => v === undefined || v === null)
      ? null : Math.max(0, Math.floor(vals.reduce((s, v) => s + Math.max(0, v), 0) / b.qty));
  };
  const fixedTarget = (parts) => {
    let min = Infinity;
    for (const p of parts) {
      const v = stockByComponent[p.sku];
      if (v === undefined || v === null) return null;
      min = Math.min(min, Math.floor(Math.max(0, v) / p.qty));
    }
    return Math.max(0, min === Infinity ? 0 : min);
  };
  for (const [sku, b] of Object.entries(bundles)) {
    if (b.type === 'pool') out[sku] = poolTarget(b);
    else if (b.type === 'mixed') {
      // Pack à composer : autant que le composant fixe (diffuseur) ET les boîtes (toutes saveurs) le permettent
      const f = fixedTarget(b.parts), p = poolTarget(b);
      out[sku] = f === null || p === null ? null : Math.min(f, p);
    } else out[sku] = fixedTarget(b.parts);
  }
  return out;
}

/** Fiche maître d'un composant parmi les fiches qui portent son SKU (calcul pur). */
function pickMaster(variants, masters) {
  const tracked = (variants || []).filter((v) => v.inventoryItem?.tracked);
  const declared = tracked.filter((v) => masters.includes(v.product?.handle));
  if (declared.length === 1) return { master: declared[0] };
  if (declared.length > 1) return { error: 'plusieurs fiches maîtres suivies' };
  if (tracked.length === 1) return { master: tracked[0] };          // composant futur non déclaré : sa seule fiche suivie
  if (tracked.length > 1) return { error: 'plusieurs fiches suivies, aucune déclarée maître' };
  return { error: (variants || []).length ? 'non suivi' : 'introuvable' };
}

function remainingToShip(o, l) {
  // Reste à expédier = quantité de la ligne − quantité déjà expédiée (expéditions réussies).
  // Pas « unfulfilledQuantity » : Shopify le met à 0 dès que MyLink a accepté la demande, alors que
  // rien n'est encore parti (constaté le 26/12/2026 : 48 commandes acceptées, 0 boîte retirée).
  const current = Number(l.currentQuantity ?? l.unfulfilledQuantity ?? 0);
  if (!(current > 0)) return 0;
  if (!l.id || !Array.isArray(o.fulfillments)) return Math.min(Number(l.unfulfilledQuantity || 0), current);
  let shipped = 0;
  for (const f of o.fulfillments) {
    if (f.status && f.status !== 'SUCCESS') continue;
    for (const fl of f.fulfillmentLineItems?.nodes || []) if (fl.lineItem?.id === l.id) shipped += Number(fl.quantity || 0);
  }
  return Math.max(0, current - shipped);
}

/**
 * Demande en attente par composant (calcul pur) : unités vendues sur des commandes pas encore expédiées,
 * que Shopify n'a PAS déjà retirées du stock de la fiche maître.
 *  - ligne d'une fiche maître : ignorée (déjà retirée du stock maître par Shopify) ;
 *  - ligne d'un pack ou d'une recharge fixe : décomposée (pack 1 mois = 1 boîte de chaque + 1 diffuseur) ;
 *  - ligne d'une recharge à composer (REC-ZERO) : ignorée (ses boîtes ont leurs propres lignes maîtres) ;
 *  - ligne d'un pack à composer : seulement ses composants fixes (le diffuseur), ses boîtes ont leurs lignes ;
 *  - ligne miroir (SKU d'un composant sur une autre fiche) : 1 pour 1.
 */
function pendingDemand(orders, { bundles, masterVariantIds, componentOfSku }) {
  const out = {};
  const add = (c, n) => { out[c] = (out[c] || 0) + n; };
  for (const o of orders || []) {
    for (const l of o.lineItems?.nodes || []) {
      const n = remainingToShip(o, l);
      if (!l.sku || n <= 0) continue;
      if (l.variant?.id && masterVariantIds.has(l.variant.id)) continue;
      const b = bundles[l.sku];
      if (b) {
        if (b.type === 'fixed' || b.type === 'mixed') b.parts.forEach((p) => add(p.sku, p.qty * n));
        continue;
      }
      const c = componentOfSku[l.sku];
      if (c) add(c, n);
    }
  }
  return out;
}

/**
 * Entrepôt de MyLink : STOCK_LOCATION_ID s'il est donné, sinon celui qui s'appelle « MyLink », sinon le seul
 * service d'expédition. Jamais « le premier venu » : on écrirait dans le mauvais entrepôt.
 * Renvoie aussi s'il s'agit d'un service d'expédition (stock géré par MyLink, quantité non modifiable).
 */
async function locationInfo() {
  const d = await shopify.graphql(`{ locations(first: 20, includeInactive: false, includeLegacy: true) { nodes { id name isFulfillmentService } } }`);
  const nodes = d.locations?.nodes || [];
  let ml;
  if (process.env.STOCK_LOCATION_ID) {
    const id = shopify.gid('Location', process.env.STOCK_LOCATION_ID);
    ml = nodes.find((n) => n.id === id) || { id, inconnu: true };
  } else {
    const fs = nodes.filter((n) => n.isFulfillmentService);
    ml = nodes.find((n) => /mylink/i.test(n.name)) || (fs.length === 1 ? fs[0] : null);
  }
  if (!ml) throw new Error('Entrepôt MyLink introuvable : régler STOCK_LOCATION_ID');
  const geree = {};
  nodes.forEach((n) => { geree[n.id] = !!n.isFulfillmentService; });
  if (ml.inconnu) geree[ml.id] = true;   // absent de la liste : on suppose géré par MyLink (on n'y écrit pas de nombre)
  return { loc: ml.id, geree };
}

/** Droits de l'appli : write_inventory pour écrire un nombre, write_products pour la politique de stock. */
async function appScopes() {
  try {
    const d = await shopify.graphql('{ currentAppInstallation { accessScopes { handle } } }');
    return new Set((d.currentAppInstallation?.accessScopes || []).map((s) => s.handle));
  } catch (e) { return null; }
}

/** Fiches Shopify par SKU (un même SKU peut être porté par plusieurs produits), avec leur stock dans l'entrepôt. */
async function variantsBySkus(skus, loc) {
  const res = {};
  const uniq = [...new Set(skus)];
  for (let i = 0; i < uniq.length; i += 30) {
    const chunk = uniq.slice(i, i + 30);
    const q = chunk.map((s) => `sku:"${s}"`).join(' OR ');
    let after = null;
    do {
      const d = await shopify.graphql(
        `query V($q: String!, $after: String, $loc: ID!) {
          productVariants(first: 100, query: $q, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { id sku inventoryPolicy product { id handle status }
              inventoryItem { id tracked inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { quantity } }
                inventoryLevels(first: 5) { nodes { location { id isFulfillmentService } quantities(names: ["available"]) { quantity } } } } }
          }
        }`, { q, after, loc });
      const pv = d.productVariants;
      for (const n of pv.nodes || []) {
        if (!chunk.includes(n.sku)) continue;   // la recherche Shopify est approximative : on ne garde que l'exact
        (res[n.sku] = res[n.sku] || []).push(n);
      }
      after = pv.pageInfo.hasNextPage ? pv.pageInfo.endCursor : null;
    } while (after);
  }
  return res;
}

/**
 * Offres de la gamme actuelle présentes dans Shopify mais absentes de compositions.json : reconnues par leur nom
 * quand il suit la règle, sinon signalées. Une panne ici n'empêche jamais la synchro des offres déclarées.
 */
async function nouvellesOffres(bundles) {
  const reconnues = {}, inconnues = [];
  try {
    let after = null, pages = 0;
    do {
      const d = await shopify.graphql(
        `query Offres($q: String!, $after: String) {
          productVariants(first: 100, query: $q, after: $after) { pageInfo { hasNextPage endCursor }
            nodes { sku product { handle status } inventoryItem { requiresShipping } } }
        }`, { q: ['PACK', 'POD', 'SEM', 'CAD', 'KIT', 'REC'].flatMap((p) => [`sku:${p}-ZERO*`, `sku:${p}-RIT*`]).join(' OR '), after });
      for (const v of d.productVariants?.nodes || []) {
        const sku = String(v.sku || '');
        if (!/^(PACK|POD|SEM|CAD|KIT|REC)-(ZERO|RIT)-/.test(sku) || bundles[sku] || reconnues[sku]) continue;
        if (v.product?.status === 'ARCHIVED' || v.inventoryItem?.requiresShipping === false) continue;
        const b = deduire(sku);
        if (b) reconnues[sku] = b;
        else if (!inconnues.some((x) => x.sku === sku)) inconnues.push({ sku, handle: v.product?.handle });
      }
      after = d.productVariants?.pageInfo?.hasNextPage ? d.productVariants.pageInfo.endCursor : null;
      pages += 1;
    } while (after && pages < 10);
  } catch (e) { return { reconnues, inconnues, erreur: e.message }; }
  return { reconnues, inconnues };
}

const levelOf = (v) => {
  const q = v.inventoryItem?.inventoryLevel?.quantities?.[0]?.quantity;
  return q === undefined || q === null ? null : Number(q);
};

/**
 * Stock d'une fiche vendue (pack, recharge, miroir) et l'entrepôt où l'écrire : celui de MyLink si la fiche y est
 * stockée, sinon son seul autre entrepôt (ex. la recharge ZÉRO, rangée à l'adresse d'origine). Plusieurs autres
 * entrepôts : on ne sait pas lequel choisir → null (on ne touche pas).
 */
function levelAndLocation(v, loc, geree = {}) {
  const q = levelOf(v);
  if (q !== null) return { qty: q, locationId: loc, geree: !!geree[loc] };
  const others = (v.inventoryItem?.inventoryLevels?.nodes || []).filter((n) => n.location?.id && n.location.id !== loc);
  if (others.length !== 1) return null;
  const x = others[0].quantities?.[0]?.quantity;
  const id = others[0].location.id;
  return x === undefined || x === null ? null
    : { qty: Number(x), locationId: id, geree: !!(others[0].location.isFulfillmentService ?? geree[id]) };
}

/**
 * Politique de stock voulue (calcul pur) : voir l'en-tête. geree = entrepôt géré par MyLink (nombre non modifiable).
 * Renvoie { politique, bloquable } ; bloquable = false si la cible est 0 mais que MyLink affiche encore du stock.
 */
function wantedPolicy(target, qty, geree) {
  if (!geree) return { politique: 'DENY', bloquable: true };   // on écrit le nombre : Shopify bloque à 0
  if (target > 0) return { politique: qty > 0 ? 'DENY' : 'CONTINUE', bloquable: true };
  return { politique: 'DENY', bloquable: qty <= 0 };
}

const isTestOrder = (o) => (o.tags || []).includes('mmz-test')
  || (o.customAttributes || []).some((a) => a.key === '_mmz_test' && String(a.value) === '1');

/** Commandes ouvertes pas encore (entièrement) expédiées, hors commandes de test. */
async function openOrders(pm) {
  const since = new Date(Date.now() - PENDING_DAYS * 86400000).toISOString().slice(0, 10);
  const filter = pm === 'held' ? 'fulfillment_status:on_hold' : '-fulfillment_status:fulfilled';
  const q = `status:open AND ${filter} AND created_at:>=${since} AND tag_not:mmz-test`;
  const out = [];
  let after = null, pages = 0;
  do {
    const d = await shopify.graphql(
      `query Pending($q: String!, $after: String) {
        orders(first: 15, query: $q, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id tags customAttributes { key value }
            lineItems(first: 30) { nodes { id sku currentQuantity unfulfilledQuantity variant { id } } }
            fulfillments(first: 10) { status fulfillmentLineItems(first: 30) { nodes { quantity lineItem { id } } } } }
        }
      }`, { q, after });
    out.push(...(d.orders?.nodes || []).filter((o) => !isTestOrder(o)));
    after = d.orders?.pageInfo?.hasNextPage ? d.orders.pageInfo.endCursor : null;
    pages += 1;
  } while (after && pages < PENDING_MAX_PAGES);
  return { orders: out, tronque: !!after };
}

// Écritures faites par ce module : le webhook « stock modifié » qu'elles déclenchent est ignoré
// (sinon chaque écriture relancerait un calcul pour rien).
const lastWritten = new Map();   // inventoryItemId → quantité écrite
let lastMeta = { key: '', at: 0 };
let shopGid = null;

async function writeQuantities(changes, loc, erreurs) {
  let ecrits = 0;
  for (let i = 0; i < changes.length; i += 100) {
    const lot = changes.slice(i, i + 100);
    const key = crypto.randomUUID();   // même clé si la requête est rejouée (réseau) : jamais appliquée deux fois
    try {
      const d = await shopify.graphql(
        `mutation Set($input: InventorySetQuantitiesInput!) {
          inventorySetQuantities(input: $input) @idempotent(key: "${key}") { userErrors { field message } }
        }`,
        { input: { name: 'available', reason: 'correction', referenceDocumentUri: 'mymoodz://stock-bundles',
          quantities: lot.map((c) => ({ inventoryItemId: c.itemId, locationId: c.locationId || loc, quantity: c.apres, changeFromQuantity: c.avant })) } });
      const ue = d.inventorySetQuantities?.userErrors || [];
      if (ue.length) erreurs.push(...ue.map((e) => e.message));
      else { ecrits += lot.length; lot.forEach((c) => lastWritten.set(c.itemId, c.apres)); }
    } catch (e) { erreurs.push(e.message); }
  }
  return ecrits;
}

/** Politique de stock (DENY / CONTINUE), par produit. N'écrit que les fiches dont la politique change. */
async function writePolicies(changes, erreurs) {
  let ecrits = 0;
  const byProduct = {};
  changes.forEach((c) => { (byProduct[c.productId] = byProduct[c.productId] || []).push(c); });
  for (const [productId, lot] of Object.entries(byProduct)) {
    try {
      const d = await shopify.graphql(
        `mutation Pol($p: ID!, $v: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { field message } }
        }`,
        { p: productId, v: lot.map((c) => ({ id: c.variantId, inventoryPolicy: c.apres })) });
      const ue = d.productVariantsBulkUpdate?.userErrors || [];
      if (ue.length) erreurs.push(...ue.map((e) => `politique ${lot.map((c) => c.sku).join(',')} : ${e.message}`));
      else ecrits += lot.length;
    } catch (e) { erreurs.push(`politique ${lot.map((c) => c.sku).join(',')} : ${e.message}`); }
  }
  return ecrits;
}

/** Stock par saveur pour le composeur (le produit Boîte ZÉRO n'est pas publié : le thème ne peut pas le lire). */
async function writeMetafield(payload, erreurs) {
  const key = JSON.stringify(payload.par_sku);
  if (key === lastMeta.key && Date.now() - lastMeta.at < META_REFRESH_MS) return 'inchangé';
  try {
    if (!shopGid) shopGid = (await shopify.graphql('{ shop { id } }')).shop.id;
    const d = await shopify.graphql(
      `mutation M($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`,
      { m: [{ ownerId: shopGid, namespace: META.namespace, key: META.key, type: 'json', value: JSON.stringify(payload) }] });
    const ue = d.metafieldsSet?.userErrors || [];
    if (ue.length) { erreurs.push('métachamp : ' + ue.map((e) => e.message).join(' ; ')); return 'erreur'; }
    lastMeta = { key, at: Date.now() };
    return 'écrit';
  } catch (e) { erreurs.push('métachamp : ' + e.message); return 'erreur'; }
}

async function run({ write = mode() === 'live' } = {}) {
  const bundles = buildBundles();
  const nouvelles = await nouvellesOffres(bundles);
  Object.assign(bundles, nouvelles.reconnues);
  const sources = componentSources();
  const masters = masterHandles();
  const pm = pendingMode();
  const { loc, geree } = await locationInfo();

  const comps = new Set();
  Object.values(bundles).forEach((b) => [...(b.pool || []), ...(b.parts || []).map((p) => p.sku)].forEach((c) => comps.add(c)));
  const compSku = (c) => sources[c] || c;
  const componentOfSku = {};
  for (const c of comps) componentOfSku[compSku(c)] = c;

  const all = await variantsBySkus([...Object.keys(bundles), ...[...comps].map(compSku)], loc);

  // 1. Stock de chaque composant sur sa fiche maître (dans l'entrepôt de MyLink)
  const masterOf = {}, stockMaitre = {}, manquants = [], nonSuivis = [], ambigus = [];
  for (const c of comps) {
    const pick = pickMaster(all[compSku(c)], masters);
    if (pick.error === 'introuvable') { manquants.push(c); continue; }
    if (pick.error === 'non suivi') { nonSuivis.push(c); continue; }
    if (pick.error) { ambigus.push({ composant: c, raison: pick.error }); continue; }
    const lvl = levelOf(pick.master);
    if (lvl === null) { manquants.push(c); continue; }
    masterOf[c] = pick.master;
    stockMaitre[c] = lvl;
  }

  // 2. Ce qui est vendu mais pas encore remonté par MyLink
  let enAttente = {}, attenteTronquee = false;
  if (pm !== 'off') {
    const masterVariantIds = new Set(Object.values(masterOf).map((v) => v.id));
    const { orders, tronque } = await openOrders(pm);
    enAttente = pendingDemand(orders, { bundles, masterVariantIds, componentOfSku });
    attenteTronquee = tronque;
  }
  const stock = {};
  for (const [c, s] of Object.entries(stockMaitre)) stock[c] = s - (enAttente[c] || 0);

  // 3. Ce qu'il faut écrire : miroirs (copie du composant) et packs/recharges (calcul)
  const targets = computeTargets(bundles, stock);
  const changes = [], politiques = [], nonBloquables = [], skipped = [];
  const consider = (sku, v, target, type) => {
    if (target === null || target === undefined) { skipped.push({ sku, handle: v.product?.handle, raison: 'composant inconnu' }); return; }
    if (!v.inventoryItem?.tracked) { skipped.push({ sku, handle: v.product?.handle, raison: 'stock non suivi', cible: target }); return; }
    const lv = levelAndLocation(v, loc, geree);
    if (lv === null) { skipped.push({ sku, handle: v.product?.handle, raison: 'pas stocké dans cet entrepôt', cible: target }); return; }
    // Entrepôt géré par MyLink : on ne touche pas au nombre (Shopify le refuse), seulement à la politique.
    if (!lv.geree && lv.qty !== target) changes.push({ type, sku, handle: v.product?.handle, itemId: v.inventoryItem.id, locationId: lv.locationId, avant: lv.qty, apres: target });
    const w = wantedPolicy(target, lv.qty, lv.geree);
    if (!w.bloquable) nonBloquables.push({ sku, handle: v.product?.handle, cible: target, stockMyLink: lv.qty });
    if (v.inventoryPolicy !== w.politique && v.product?.id) {
      politiques.push({ type, sku, handle: v.product?.handle, productId: v.product.id, variantId: v.id,
        avant: v.inventoryPolicy, apres: w.politique, cible: target, stock: lv.qty, entrepotMyLink: lv.geree });
    }
  };
  for (const c of comps) {
    for (const v of all[compSku(c)] || []) {
      if (masterOf[c] && v.id === masterOf[c].id) continue;           // fiche maître : MyLink seul l'écrit
      const t = stock[c] === undefined ? null : Math.max(0, stock[c]);
      consider(compSku(c), v, t, 'miroir');
    }
  }
  for (const [sku, target] of Object.entries(targets)) {
    for (const v of all[sku] || []) consider(sku, v, target, 'pack');
  }

  const erreurs = [];
  const scopes = changes.length || politiques.length ? await appScopes() : null;   // lu aussi en aperçu : le journal dit s'il manque un droit
  const manque = (s) => scopes && !scopes.has(s);
  let ecrits = 0, politiquesEcrites = 0;
  if (write && changes.length) {
    if (manque('write_inventory')) erreurs.push('droit write_inventory manquant : nombres non écrits');
    else ecrits = await writeQuantities(changes, loc, erreurs);
  }
  // La politique passe après les nombres : une fiche remise à son vrai stock avant de passer en DENY.
  if (write && politiques.length) {
    if (manque('write_products')) erreurs.push('droit write_products manquant : politiques de stock non écrites');
    else politiquesEcrites = await writePolicies(politiques, erreurs);
  }

  // 4. Stock par saveur pour le composeur
  const parVariante = {}, parSku = {};
  for (const c of comps) {
    const v = stock[c] === undefined ? null : Math.max(0, stock[c]);
    parSku[compSku(c)] = v;
    if (masterOf[c]) parVariante[shopify.legacyId(masterOf[c].id)] = v;
  }
  const metachamp = write
    ? await writeMetafield({ maj: new Date().toISOString(), par_variante: parVariante, par_sku: parSku }, erreurs)
    : 'non écrit (aperçu)';

  const report = { mode: mode(), ecriture: !!write, entrepot: loc, attente: pm, attenteTronquee,
    stockMaitre, enAttente, stockComposants: stock,
    offresReconnues: Object.keys(nouvelles.reconnues), offresInconnues: nouvelles.inconnues, offresErreur: nouvelles.erreur || null,
    composantsIntrouvables: manquants, composantsNonSuivis: nonSuivis, composantsAmbigus: ambigus,
    changements: changes, ecrits, politiques, politiquesEcrites, nonBloquables, droits: scopes ? [...scopes] : null,
    erreurs, ignores: skipped, metachamp };
  console.log('[stock]', JSON.stringify({ mode: report.mode, attente: pm, changements: changes.length, ecrits,
    politiques: politiques.length, politiquesEcrites, nonBloquables: nonBloquables.length, erreurs: erreurs.length,
    droitsManquants: scopes ? ['write_inventory', 'write_products'].filter((x) => !scopes.has(x)) : 'non lus',
    introuvables: manquants, nonSuivis, ambigus: ambigus.length, metachamp }));
  // Détail lisible dans les journaux de Render (une ligne par sorte)
  if (changes.length) console.log('[stock] nombres', changes.map((c) => `${c.sku} ${c.avant}→${c.apres}`).join(' | '));
  if (politiques.length) console.log('[stock] politiques', politiques.map((c) => `${c.sku} ${c.avant}→${c.apres} (cible ${c.cible}, stock ${c.stock})`).join(' | '));
  if (nonBloquables.length) console.log('[stock] non bloquables', nonBloquables.map((c) => `${c.sku} cible ${c.cible} MyLink ${c.stockMyLink}`).join(' | '));
  if (report.offresReconnues.length) console.log('[stock] offres reconnues par leur nom', report.offresReconnues.join(', '));
  if (report.offresInconnues.length) console.log('[stock] OFFRES INCONNUES, à ajouter dans compositions.json', report.offresInconnues.map((x) => `${x.sku} (${x.handle})`).join(' | '));
  if (report.offresErreur) console.log('[stock] nouvelles offres non vérifiées', report.offresErreur);
  if (erreurs.length) console.log('[stock] erreurs', erreurs.slice(0, 5).join(' | '));
  return report;
}

// --- Déclenchement : regroupe les rafales de webhooks (une commande = plusieurs mouvements)
let timer = null, running = false, again = false;
function schedule(delayMs = 15000) {
  if (mode() === 'off') return;
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    if (running) { again = true; return; }
    running = true;
    try { await run(); } catch (e) { console.error('[stock] échec', e.message); }
    running = false;
    if (again) { again = false; schedule(1000); }
  }, delayMs);
}

/** Webhook « niveau de stock modifié » : on ignore l'écho de nos propres écritures, tout le reste relance le calcul. */
function onInventoryWebhook(payload) {
  const item = payload?.inventory_item_id ? shopify.gid('InventoryItem', payload.inventory_item_id) : null;
  if (item && lastWritten.has(item) && lastWritten.get(item) === Number(payload.available)) {
    lastWritten.delete(item);
    return 'ignoré (notre écriture)';
  }
  schedule();
  return 'programmé';
}

async function ensureInventoryWebhook(uri) {
  const topic = 'INVENTORY_LEVELS_UPDATE';
  const d = await shopify.graphql(`query S($t: [WebhookSubscriptionTopic!]) { webhookSubscriptions(first: 50, topics: $t) {
    nodes { uri } } }`, { t: [topic] });
  if ((d.webhookSubscriptions?.nodes || []).some((n) => n.uri === uri)) return 'exists';
  const c = await shopify.graphql(`mutation C($t: WebhookSubscriptionTopic!, $u: String!) {
    webhookSubscriptionCreate(topic: $t, webhookSubscription: { uri: $u, format: JSON }) { userErrors { field message } } }`,
  { t: topic, u: uri });
  const ue = c.webhookSubscriptionCreate?.userErrors || [];
  if (ue.length) throw new Error(ue.map((e) => e.message).join(' ; '));
  return 'created';
}

module.exports = { nouvellesOffres, computeTargets, pickMaster, pendingDemand, remainingToShip, levelAndLocation, wantedPolicy, run, schedule, onInventoryWebhook, ensureInventoryWebhook, mode };
