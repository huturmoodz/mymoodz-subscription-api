// core/kits/unpaidAddons.js
// Ajout après achat (Aftersell) accepté mais jamais payé : retrouve la ligne et la retire de la commande.
//
// Constaté sur les commandes (25/12/2026) :
//  - si le paiement de l'ajout échoue (ou n'a pas lieu), Shopify ajoute quand même l'article : la commande passe
//    « Partiellement payée » (MM#6228889 le 22/12, MM#6229009 le 24/12) ;
//  - Aftersell retire lui-même l'article impayé au bout de 65 min (son réglage « Partially paid removal delay »),
//    comme sur #6224899, #6226149 et #6226259 en novembre ;
//  - depuis MyLink, la commande partait au logisticien à 15 min, avant ce nettoyage : sur les deux commandes de
//    décembre, Aftersell n'a rien retiré et MyLink a expédié MM#6229009 avec l'article non payé.
// Le délai logisticien (delayGuard) n'envoie donc plus une commande partiellement payée. Ce module est le filet
// de sécurité : si elle l'est toujours au bout de 24 h, on retire nous-mêmes l'ajout, puis le reste part.
//
// On ne retire que ce qu'on sait attribuer : des lignes ajoutées par Aftersell, encore entières, pas expédiées,
// dont le montant égale exactement le reste à payer. Sinon on ne touche à rien (« à vérifier » à la main).

const shopify = require('./shopify');

const AFTERSELL = /aftersell/i;
const cents = (x) => Math.round(Number(x || 0) * 100);
const num = (id) => String(id || '').split('/').pop();

const ADDON_QUERY = `query UnpaidAddons($id: ID!) {
  order(id: $id) {
    id name displayFinancialStatus
    totalOutstandingSet { shopMoney { amount } }
    lineItems(first: 50) { nodes { id sku currentQuantity unfulfilledQuantity variant { id } } }
    agreements(first: 10) {
      nodes {
        reason
        app { title }
        sales(first: 20) {
          nodes {
            actionType lineType quantity
            totalAmount { shopMoney { amount } }
            ... on ProductSale { lineItem { id } }
          }
        }
      }
    }
  }
}`;

/**
 * Lignes d'ajout après achat qui expliquent exactement le reste à payer (calcul pur).
 * @returns {{ lines: Array<{id, sku, variantId, quantity, amount}>, reason: string|null }}
 */
function pickUnpaidAddons(o) {
  const outstanding = cents(o?.totalOutstandingSet?.shopMoney?.amount);
  if (!(outstanding > 0)) return { lines: [], reason: 'rien_a_payer' };

  // Quantité et montant nets ajoutés par Aftersell, ligne par ligne (un retrait par Aftersell s'annule ici).
  const added = new Map();
  for (const a of o.agreements?.nodes || []) {
    if (a.reason !== 'ORDER_EDIT' || !AFTERSELL.test(a.app?.title || '')) continue;
    for (const s of a.sales?.nodes || []) {
      if (s.lineType !== 'PRODUCT' || !s.lineItem?.id) continue;
      const cur = added.get(s.lineItem.id) || { qty: 0, amount: 0 };
      cur.qty += Number(s.quantity || 0);
      cur.amount += cents(s.totalAmount?.shopMoney?.amount);
      added.set(s.lineItem.id, cur);
    }
  }

  const items = new Map((o.lineItems?.nodes || []).map((l) => [l.id, l]));
  const candidates = [];
  for (const [id, { qty, amount }] of added) {
    const li = items.get(id);
    if (!li || qty <= 0 || amount <= 0) continue;
    const current = Number(li.currentQuantity || 0);
    if (current !== qty) continue;                                   // quantité changée depuis : on ne devine pas
    if (Number(li.unfulfilledQuantity || 0) < current) continue;     // déjà (en partie) expédiée
    candidates.push({ id, sku: li.sku || '', variantId: li.variant?.id || null, quantity: current, amount });
  }
  if (!candidates.length) return { lines: [], reason: 'aucun_ajout_aftersell' };
  if (candidates.length > 8) return { lines: [], reason: 'trop_d_ajouts' };

  // Le seul groupe d'ajouts dont le total égale le reste à payer (un ajout payé et un impayé : on garde l'impayé).
  const matches = [];
  for (let mask = 1; mask < (1 << candidates.length); mask += 1) {
    let sum = 0;
    candidates.forEach((c, i) => { if (mask & (1 << i)) sum += c.amount; });
    if (sum === outstanding) matches.push(mask);
  }
  if (matches.length !== 1) return { lines: [], reason: matches.length ? 'ambigu' : 'montant_different' };
  return { lines: candidates.filter((_, i) => matches[0] & (1 << i)), reason: null };
}

/** Ligne correspondante dans l'édition de commande (même numéro de ligne, sinon une seule ligne identique). */
function matchCalculated(line, calcLines) {
  const same = (c) => (c.sku || '') === line.sku && Number(c.quantity) === line.quantity;
  const byId = calcLines.find((c) => num(c.id) === num(line.id) && same(c));
  if (byId) return byId;
  const alike = calcLines.filter((c) => same(c) && (c.variant?.id || null) === line.variantId
    && Number(c.editableQuantity ?? c.quantity) >= line.quantity);
  return alike.length === 1 ? alike[0] : null;
}

function check(payload, label) {
  const errors = payload?.userErrors || [];
  if (errors.length) {
    const err = new Error(`${label} : ${errors.map((e) => e.message).join(' ; ')}`);
    err.userErrors = errors;
    throw err;
  }
  return payload;
}

/**
 * Retire de la commande les ajouts après achat impayés (remise en stock, client non prévenu).
 * @returns {{ removed: boolean, reason?: string, lines?: string[] }}
 */
async function removeUnpaidAddons(orderId) {
  const data = await shopify.graphql(ADDON_QUERY, { id: shopify.gid('Order', orderId) });
  const o = data?.order;
  if (!o) return { removed: false, reason: 'commande_introuvable' };
  const pick = pickUnpaidAddons(o);
  if (!pick.lines.length) return { removed: false, reason: pick.reason };

  const begin = await shopify.graphql(
    `mutation Begin($id: ID!) {
      orderEditBegin(id: $id) {
        calculatedOrder { id lineItems(first: 50) { nodes { id quantity editableQuantity sku variant { id } } } }
        userErrors { field message }
      }
    }`,
    { id: o.id }
  );
  check(begin.orderEditBegin, 'orderEditBegin');
  const calc = begin.orderEditBegin.calculatedOrder;
  const calcLines = calc.lineItems?.nodes || [];
  // Toutes les lignes retrouvées avant de modifier quoi que ce soit (sinon l'édition est abandonnée, rien ne change).
  const targets = pick.lines.map((l) => ({ line: l, calc: matchCalculated(l, calcLines) }));
  const missing = targets.find((t) => !t.calc);
  if (missing) return { removed: false, reason: `ligne_introuvable_${missing.line.sku}` };

  for (const t of targets) {
    const set = await shopify.graphql(
      `mutation SetQty($id: ID!, $lineItemId: ID!) {
        orderEditSetQuantity(id: $id, lineItemId: $lineItemId, quantity: 0, restock: true) {
          calculatedLineItem { id }
          userErrors { field message }
        }
      }`,
      { id: calc.id, lineItemId: t.calc.id }
    );
    check(set.orderEditSetQuantity, 'orderEditSetQuantity');
  }
  const note = `MMZ-PAIEMENT : ajout après achat non payé au bout de 24 h, retiré par le serveur (${pick.lines.map((l) => l.sku).join(', ')}). Le reste part chez MyLink.`;
  const commit = await shopify.graphql(
    `mutation Commit($id: ID!, $note: String) {
      orderEditCommit(id: $id, notifyCustomer: false, staffNote: $note) {
        order { id }
        userErrors { field message }
      }
    }`,
    { id: calc.id, note }
  );
  check(commit.orderEditCommit, 'orderEditCommit');
  return { removed: true, lines: pick.lines.map((l) => l.sku) };
}

module.exports = { pickUnpaidAddons, matchCalculated, removeUnpaidAddons, ADDON_QUERY };
