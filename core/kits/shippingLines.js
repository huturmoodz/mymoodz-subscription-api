// core/kits/shippingLines.js
// Un seul mode de livraison par commande chez MyLink (règle d'Hugo, 28/12/2026).
//
// Constaté (MM#6229919, MM#6229839, MM#6229039…) : à la première commande d'un abonnement, Shopify enregistre
// DEUX lignes d'expédition sur la commande : le mode choisi pour ce colis (« Premier envoi ») et celui des envois
// suivants (« Envois récurrents », toujours à 0 € sur cette commande). Le logiciel de MyLink met les deux titres bout
// à bout (« Livraison Express + suivi (2-3j) and Livraison en point relais ») : il ne sait plus quel transporteur
// prendre et MyLink corrige à la main. La ligne des envois suivants ne sert à rien sur la commande (le contrat
// d'abonnement garde son propre mode) : on la retire juste avant d'envoyer la commande à MyLink (fin des 15 min).
//
// Filet de sécurité des renouvellements : un renouvellement (ligne d'abonnement, une seule ligne d'expédition) en
// point relais SANS point relais choisi part en « Standard » (domicile, même prix). Depuis le 28/12 les abonnements
// n'ont plus le relais (profil d'expédition « Abonnements ») : ce filet ne sert qu'aux contrats d'avant.
//
// Nom connu de MyLink : le logiciel de MyLink range les commandes d'après le texte EXACT du mode de livraison. Un
// abonnement qui arrive avec un nom qu'il ne connaît pas (anciens contrats : « Livraison Offerte »…) est renommé avant
// l'envoi : « Standard » en France, « Livraison à Domicile avec Suivi 4-6 Jours » ailleurs, même prix. Un nom inconnu
// qui ressemble à un Express ou à un relais n'est jamais deviné : la commande part telle quelle, avec le tag.
//
// Jamais : retirer une ligne payée (le total payé ne bouge pas), toucher une commande déjà envoyée à MyLink, deviner.
// En cas de doute rien ne change, la commande part comme avant et porte le tag mmz-livraison-a-verifier.
// Interrupteur : SHIPPING_CLEANUP = on (défaut) | dry (note seulement ce qu'il ferait) | off.

const shopify = require('./shopify');

const TAG = 'mmz-livraison-a-verifier';
const INTERNATIONAL = 'Livraison à Domicile avec Suivi 4-6 Jours';
// Les seuls noms que MyLink reconnaît (au caractère près) : ceux des profils d'expédition depuis le 23/12/2026.
const MYLINK_NAMES = new Set(['Standard', 'Livraison Express + suivi (2-3j)', 'Livraison en point relais', INTERNATIONAL]);
const cents = (x) => Math.round(Number(x || 0) * 100);
const num = (id) => String(id || '').split('/').pop();
const byId = (a, b) => (BigInt(num(a.id) || 0) < BigInt(num(b.id) || 0) ? -1 : 1);

const mode = () => {
  const m = String(process.env.SHIPPING_CLEANUP || 'on').trim().toLowerCase();
  return ['off', 'dry', 'on'].includes(m) ? m : 'on';
};

const QUERY = `query ModeLivraison($id: ID!) {
  order(id: $id) {
    id name tags cancelledAt currencyCode
    shippingAddress { countryCodeV2 }
    shippingLines(first: 10) {
      nodes {
        id title code source isRemoved
        currentDiscountedPriceSet { shopMoney { amount } }
      }
    }
    lineItems(first: 100) { nodes { id currentQuantity sellingPlan { sellingPlanId } } }
    fulfillmentOrders(first: 20) {
      nodes {
        id status requestStatus
        deliveryMethod { methodType presentedName serviceCode }
        assignedLocation { location { id fulfillmentService { id } } }
      }
    }
    relais: metafield(namespace: "order", key: "chronopost-relay-id") { value }
  }
}`;

const paid = (l) => cents(l.currentDiscountedPriceSet?.shopMoney?.amount);
const isRelay = (l) => /relais|2shop|pickup/i.test(l.title || '') || /^chronopost/i.test(l.code || '')
  || /chronopost/i.test(l.source || '');
const isExpress = (l) => /express/i.test(l.title || '');
const isSubscription = (o) => (o.lineItems?.nodes || [])
  .some((l) => l.sellingPlan && Number(l.currentQuantity ?? 1) > 0);
const atLogistician = (fo) => Boolean(fo.assignedLocation?.location?.fulfillmentService);
const describe = (p) => [
  ...(p.remove || []).map((l) => `retire « ${l.title} » (${(paid(l) / 100).toFixed(2)} €)`),
  ...(p.add ? [`ajoute « ${p.add.title} » (${p.add.amount} €)`] : []),
  ...(p.keep ? [`garde « ${p.keep.title} »`] : []),
].join(', ');

/**
 * Ce qu'il faut faire des lignes d'expédition d'une commande (calcul pur).
 * @returns {{action:'none'|'alert'|'remove'|'swap', reason?:string, keep?:object, remove?:object[], add?:{title,amount}}}
 */
function plan(o) {
  if (!o || o.cancelledAt) return { action: 'none', reason: 'annulee' };
  const lines = (o.shippingLines?.nodes || []).filter((l) => !l.isRemoved);
  const fos = o.fulfillmentOrders?.nodes || [];
  // MyLink a déjà la commande (ou une partie) : on n'y touche plus.
  if (fos.some((fo) => atLogistician(fo) && fo.requestStatus && fo.requestStatus !== 'UNSUBMITTED')) {
    return { action: 'none', reason: 'deja_chez_mylink' };
  }
  const sub = isSubscription(o);

  if (lines.length >= 2) {
    if (!sub) return { action: 'alert', reason: 'plusieurs_modes_hors_abonnement' };
    // Le mode de CE colis : Shopify crée sa ligne avant celle des envois suivants (9 commandes sur 9 en décembre,
    // et c'est elle qui porte la remise « Livraison offerte »). MyLink lit les lignes de la commande, pas les demandes.
    const sorted = [...lines].sort(byId);
    const keep = sorted[0];
    // Contrôle : si toutes les demandes d'expédition disent un autre mode, présent sur la commande, on ne devine pas.
    const methods = fos.map((fo) => fo.deliveryMethod).filter((d) => d && d.presentedName);
    const names = [...new Set(methods.map((d) => d.presentedName))];
    const matches = (l, dm) => l.title === dm.presentedName || Boolean(dm.serviceCode && l.code === dm.serviceCode);
    if (names.length === 1 && !matches(keep, methods[0]) && sorted.some((l) => matches(l, methods[0]))) {
      return { action: 'alert', reason: 'mode_incertain' };
    }
    const remove = sorted.slice(1);
    if (remove.some((l) => paid(l) > 0)) return { action: 'alert', reason: 'deux_modes_payes' };
    return { action: 'remove', keep, remove };
  }

  // Renouvellement en point relais sans point choisi : il partirait « relais » à une adresse de domicile.
  if (lines.length === 1 && sub && isRelay(lines[0]) && !o.relais?.value) {
    return { action: 'swap', remove: [lines[0]], add: { title: 'Standard', amount: (paid(lines[0]) / 100).toFixed(2) } };
  }
  // Abonnement avec un nom que MyLink ne connaît pas (ex. « Livraison Offerte » des anciens contrats) : même livraison
  // à domicile, au nom qu'il connaît, au même prix. Comparaison exacte : MyLink ne reconnaît que le texte exact.
  if (lines.length === 1 && sub && !MYLINK_NAMES.has(lines[0].title)) {
    if (isRelay(lines[0]) || isExpress(lines[0])) return { action: 'alert', reason: 'nom_inconnu_de_mylink' };
    const title = (o.shippingAddress?.countryCodeV2 || 'FR') === 'FR' ? 'Standard' : INTERNATIONAL;
    return { action: 'swap', why: 'nom_inconnu', remove: [lines[0]], add: { title, amount: (paid(lines[0]) / 100).toFixed(2) } };
  }
  return { action: 'none', reason: lines.length ? 'un_seul_mode' : 'aucun_mode' };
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

/** Applique le plan par une édition de commande (client non prévenu). Rien n'est enregistré avant la validation. */
async function apply(o, p) {
  const begin = await shopify.graphql(
    `mutation Begin($id: ID!) {
      orderEditBegin(id: $id) {
        calculatedOrder { id shippingLines { id title stagedStatus } }
        userErrors { field message }
      }
    }`,
    { id: o.id }
  );
  check(begin.orderEditBegin, 'orderEditBegin');
  const calc = begin.orderEditBegin.calculatedOrder;
  // Dans l'édition, chaque ligne garde son numéro (CalculatedShippingLine/<n°> = ShippingLine/<n°>).
  const targets = p.remove.map((l) => (calc.shippingLines || [])
    .find((c) => num(c.id) === num(l.id) && c.title === l.title && c.stagedStatus !== 'REMOVED') || null);
  if (targets.some((t) => !t)) return { changed: false, reason: 'ligne_introuvable' };   // édition abandonnée

  for (const t of targets) {
    const r = await shopify.graphql(
      `mutation Remove($id: ID!, $line: ID!) {
        orderEditRemoveShippingLine(id: $id, shippingLineId: $line) {
          calculatedOrder { id }
          userErrors { field message }
        }
      }`,
      { id: calc.id, line: t.id }
    );
    check(r.orderEditRemoveShippingLine, 'orderEditRemoveShippingLine');
  }
  if (p.add) {
    const r = await shopify.graphql(
      `mutation Add($id: ID!, $line: OrderEditAddShippingLineInput!) {
        orderEditAddShippingLine(id: $id, shippingLine: $line) {
          calculatedShippingLine { id }
          userErrors { field message }
        }
      }`,
      { id: calc.id, line: { title: p.add.title, price: { amount: p.add.amount, currencyCode: o.currencyCode || 'EUR' } } }
    );
    check(r.orderEditAddShippingLine, 'orderEditAddShippingLine');
  }
  const note = p.why === 'nom_inconnu'
    ? `MMZ-LIVRAISON : nom de livraison inconnu de MyLink (« ${p.remove[0].title} ») remplacé par « ${p.add.title} » (même livraison à domicile, même prix) par le serveur.`
    : p.add
    ? `MMZ-LIVRAISON : renouvellement en point relais sans point relais choisi, passé en ${p.add.title} (domicile, même prix) par le serveur.`
    : `MMZ-LIVRAISON : mode des envois suivants de l'abonnement retiré par le serveur (${p.remove.map((l) => l.title).join(', ')}, 0 €). MyLink reçoit un seul mode : ${p.keep.title}.`;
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
  return { changed: true };
}

async function flag(o, reason) {
  console.error('[mode unique]', o.name, 'à vérifier :', reason);
  if ((o.tags || []).includes(TAG)) return;
  try { await shopify.addTags(o.id, [TAG]); } catch (e) { console.error('[mode unique] tag', o.name, e.message); }
}

/**
 * Avant l'envoi à MyLink : une seule ligne d'expédition sur la commande. Ne lève jamais d'erreur : au pire rien ne
 * change et la commande part comme avant (tag mmz-livraison-a-verifier).
 * @returns {{action, changed?, dry?, reason?, what?}}
 */
async function ensureSingleMode(orderId) {
  const m = mode();
  if (m === 'off') return { action: 'none', reason: 'desactive' };
  let o;
  try {
    o = (await shopify.graphql(QUERY, { id: shopify.gid('Order', orderId) }))?.order;
  } catch (e) {
    console.error('[mode unique] lecture', orderId, e.message);
    return { action: 'none', reason: 'lecture_impossible' };
  }
  if (!o) return { action: 'none', reason: 'commande_introuvable' };
  const p = plan(o);
  if (p.action === 'none') return p;
  if (p.action === 'alert') {
    await flag(o, p.reason);
    return p;
  }
  const what = describe(p);
  if (m === 'dry') {
    console.log('[mode unique] (essai, rien modifié)', o.name, what);
    return { action: p.action, dry: true, what };
  }
  try {
    const r = await apply(o, p);
    if (!r.changed) {
      await flag(o, r.reason);
      return { action: 'alert', reason: r.reason };
    }
    console.log('[mode unique]', o.name, what);
    return { action: p.action, changed: true, what };
  } catch (e) {
    await flag(o, `edition_impossible : ${e.message}`);
    return { action: 'alert', reason: e.message };
  }
}

module.exports = { ensureSingleMode, plan, mode, isRelay, QUERY, TAG, MYLINK_NAMES };
