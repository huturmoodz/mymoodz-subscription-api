// core/kits/delayGuard.js
// Délai avant envoi au logisticien (15 min) : rien ne part chez MyLink avant 15 minutes après la création
// de la commande, le temps que les boîtes du composeur, le cadeau fidélité ou l'offre après achat s'ajoutent.
//
// Ce serveur pose lui-même l'attente « MMZ-DELAI-15 » (handle mmz-delai) sur chaque demande d'expédition
// confiée à un logisticien (emplacement d'un service d'expédition : MyLink FR00037), et la lève lui-même
// 15 minutes après la création de la commande. Une seule horloge : la création de la commande. Jamais 15 + 15.
//
// Pourquoi le serveur et plus seulement Flow (constaté le 21/12/2026) : à la création, Shopify suspend déjà la
// commande pendant la page après achat. Le flux Flow « Délai logisticien » voit « already on hold » et ne pose
// pas son attente ; la commande repart dès la fin de la page après achat, sans délai. Shopify accepte plusieurs
// attentes sur une même demande (une par application, chacune avec son handle) : la nôtre tient même si une
// autre appli en a posé une.
//
// Le flux Flow peut rester actif : il compte aussi depuis la création et lève à 15 min ce qui porte la note
// MMZ-DELAI-15 ; il ne rallonge rien. Les autres attentes (commande de test, kit bloqué « mmz-kit », fraude,
// équipe) ne sont jamais levées ici.
//
// Ne fait rien si DELAY_GUARD_MINUTES vaut 0 ou est absente (défaut).

const shopify = require('./shopify');
const { isParentVariant, isPackVariant, config } = require('./config');
const { withLock } = require('./lock');

const HANDLE = 'mmz-delai';
const MARK = 'MMZ-DELAI-15';
const NOTE = `${MARK} : délai avant envoi logisticien (serveur)`;

const minutes = () => {
  const n = parseInt(process.env.DELAY_GUARD_MINUTES, 10);
  return Number.isInteger(n) && n > 1 ? n : 0;
};
const isDelayHold = (h) => h.handle === HANDLE || String(h.reasonNotes || '').includes(MARK);
const isOurDelay = (h) => h.handle === HANDLE;
const fos = (order) => order?.fulfillmentOrders?.nodes || [];
const ageOf = (order, now) => now - new Date(order.createdAt).getTime();
// Demande confiée à un logisticien (MyLink) : son emplacement est celui d'un service d'expédition.
// Les commandes préparées à la main (71 Quai de la gare, ancienne gamme) ne sont pas retenues.
const atLogistician = (fo) => Boolean(fo.assignedLocation?.location?.fulfillmentService);

/** Demandes d'expédition à retenir maintenant (calcul pur). */
function toHold(order, now = Date.now(), win = minutes()) {
  if (!win || !order || order.cancelledAt || !order.createdAt) return [];
  const age = ageOf(order, now);
  if (!(age >= 0 && age < (win - 1) * 60000)) return [];   // marge d'1 min avant la levée
  return fos(order).filter((fo) => {
    if (!['OPEN', 'SCHEDULED', 'ON_HOLD'].includes(fo.status)) return false;
    if (!atLogistician(fo)) return false;
    if ((fo.fulfillmentHolds || []).some(isDelayHold)) return false;
    const lines = (fo.lineItems?.nodes || []).filter((l) => Number(l.remainingQuantity) > 0);
    if (!lines.length) return false;
    if (!lines.some((l) => l.requiresShipping !== false)) return false;   // rien à expédier (application numérique)
    // Ligne Recharge seule : rien de physique, close à part par le traitement des kits
    if (lines.every((l) => isParentVariant(shopify.legacyId(l.lineItem?.variant?.id)))) return false;
    return true;
  });
}

/** Nos attentes de délai arrivées à échéance (calcul pur) : [{ fo, holdIds }]. */
function toRelease(order, now = Date.now(), win = minutes()) {
  if (!win || !order || !order.createdAt) return [];
  if (!order.cancelledAt && ageOf(order, now) < win * 60000) return [];
  return fos(order)
    .filter((fo) => fo.status === 'ON_HOLD')
    .map((fo) => ({ fo, holdIds: (fo.fulfillmentHolds || []).filter(isOurDelay).map((h) => h.id) }))
    .filter((x) => x.holdIds.length);
}

// Après la levée (par ce serveur ou par Flow), Shopify n'envoie pas tout seul la demande au logisticien :
// la demande reste « non traitée » (constaté le 21/12 sur MM#6228699). On l'envoie nous-mêmes.
// Jamais une demande dont MyLink a accepté l'annulation (requestStatus CANCELLATION_ACCEPTED), jamais une
// commande annulée ou remboursée, jamais une demande encore en attente (test, kit bloqué, fraude…).
const REFUNDED = new Set(['REFUNDED', 'PARTIALLY_REFUNDED', 'VOIDED']);

// Pack à composer (diffuseur seul dans la recette MyLink) : jamais envoyé avant que ses boîtes soient
// ajoutées (tag mmz-kit-ok), même si une attente a été levée entre-temps (Flow, serveur en panne puis rattrapage).
const packNotReady = (order) => (order.lineItems?.nodes || []).some((l) =>
  isPackVariant(shopify.legacyId(l.variant?.id)) && Number(l.currentQuantity ?? l.quantity ?? 0) > 0)
  && !(order.tags || []).includes(config.tags.ok);

/** Demandes à envoyer au logisticien maintenant (calcul pur). */
function toRequest(order, now = Date.now(), win = minutes()) {
  if (!win || !order || order.cancelledAt || !order.createdAt) return [];
  if (REFUNDED.has(String(order.displayFinancialStatus || ''))) return [];
  if (packNotReady(order)) return [];
  const age = ageOf(order, now);
  if (age < win * 60000 || age > 24 * 3600 * 1000) return [];
  return fos(order).filter((fo) => fo.status === 'OPEN' && fo.requestStatus === 'UNSUBMITTED' && atLogistician(fo)
    && !(fo.fulfillmentHolds || []).length
    && (fo.lineItems?.nodes || []).some((l) => Number(l.remainingQuantity) > 0 && l.requiresShipping !== false));
}

/** Envoie au logisticien les demandes libérées d'une commande déjà lue. Retourne le nombre de demandes envoyées. */
async function requestDue(order, now = Date.now()) {
  const list = toRequest(order, now);
  for (const fo of list) await shopify.submitFulfillmentRequest(fo.id);
  if (list.length) console.log('[délai]', order.name, `${list.length} demande(s) envoyée(s) au logisticien`);
  return list.length;
}

/** Retient les demandes concernées d'une commande déjà lue. Retourne le nombre de demandes retenues. */
async function protect(order) {
  const list = toHold(order);
  for (const fo of list) await shopify.holdFulfillmentOrder(fo.id, NOTE, HANDLE);
  if (list.length) console.log('[délai]', order.name, `${list.length} demande(s) d'expédition retenue(s)`);
  return list.length;
}

/** Lève nos attentes arrivées à échéance sur une commande déjà lue. Retourne le nombre de demandes libérées. */
async function releaseDue(order, now = Date.now()) {
  const list = toRelease(order, now);
  for (const { fo, holdIds } of list) await shopify.releaseFulfillmentOrderHold(fo.id, holdIds);
  if (list.length) console.log('[délai]', order.name, `${list.length} demande(s) libérée(s) après le délai`);
  return list.length;
}

// Levée à l'heure : un minuteur par commande retenue (perdu si le serveur redémarre : le balayage prend le relais).
const timers = new Map();
function scheduleRelease(order) {
  const id = shopify.legacyId(order.id);
  if (timers.has(id)) return;
  const wait = Math.max(0, minutes() * 60000 - ageOf(order, Date.now())) + 15000;
  const t = setTimeout(() => {
    timers.delete(id);
    withLock(`order:${id}`, async () => {
      if (await releaseDue(await shopify.getOrder(id))) await new Promise((r) => setTimeout(r, 3000));
      return requestDue(await shopify.getOrder(id));
    })
      .catch((e) => console.error('[délai] levée', id, e.message));
  }, wait);
  if (t.unref) t.unref();
  timers.set(id, t);
}

/** Point d'entrée du webhook « commande créée / modifiée » (après le traitement des kits). */
async function guardOrder(orderId) {
  if (!minutes()) return { skipped: true, reason: 'delai_desactive' };
  return withLock(`order:${shopify.legacyId(orderId)}`, async () => {
    const order = await shopify.getOrder(orderId);
    if (!order) return { skipped: true, reason: 'commande_introuvable' };
    const liberees = await releaseDue(order);
    if (liberees) return { retenues: 0, liberees, envoyees: await requestDue(await shopify.getOrder(orderId)) };
    const envoyees = await requestDue(order);
    if (envoyees) return { retenues: 0, liberees: 0, envoyees };
    const retenues = await protect(order);
    const held = retenues || fos(order).some((fo) => (fo.fulfillmentHolds || []).some(isOurDelay));
    if (held) scheduleRelease(order);
    return { retenues, liberees: 0 };
  });
}

/**
 * Balayage de secours (toutes les 5 min, et au réveil du serveur) : lève nos attentes échues sur les
 * commandes des dernières 24 h. Couvre un redémarrage ou une mise en veille du serveur.
 */
async function sweep(now = Date.now()) {
  if (!minutes()) return { skipped: true };
  const since = new Date(now - 24 * 3600 * 1000).toISOString();
  const data = await shopify.graphql(
    `query Held($q: String!) { orders(first: 40, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { id } } }`,
    { q: `created_at:>=${since} fulfillment_status:unshipped status:open` }
  );
  let liberees = 0;
  let envoyees = 0;
  for (const { id } of data?.orders?.nodes || []) {
    try {
      await withLock(`order:${shopify.legacyId(id)}`, async () => {
        const n = await releaseDue(await shopify.getOrder(id), now);
        liberees += n;
        envoyees += await requestDue(await shopify.getOrder(id), now);
      });
    } catch (e) { console.error('[délai] balayage', id, e.message); }
  }
  if (liberees || envoyees) console.log('[délai] balayage :', liberees, 'libérée(s),', envoyees, 'envoyée(s) au logisticien');
  return { liberees, envoyees };
}

module.exports = { guardOrder, protect, releaseDue, requestDue, sweep, toHold, toRelease, toRequest, isDelayHold, minutes, HANDLE, MARK };
