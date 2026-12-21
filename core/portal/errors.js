// core/portal/errors.js
// Codes d'erreur stables renvoyés aux pages « Mon abonnement » et « Mes saveurs ».
// La page affiche le texte de sa langue (fichiers de traduction du thème, clés mmz.portail.err.<code>).
// Le texte français reste dans la réponse (« error ») : la page française l'affiche tel quel.
// But : qu'un client comprenne toujours pourquoi ça n'a pas marché, et ne réessaie jamais en boucle
// quelque chose qui ne peut pas marcher (ex. Seal refuse un 2e débit dans les 24 h).

/** Textes français des refus venus de Seal ou du serveur (le reste vient des contrôles du portail). */
const FR = {
  recent_charge: "Ta dernière livraison vient d'être lancée. Tu pourras avancer la prochaine à partir de demain. Rien n'a changé.",
  payment: "Ta banque a refusé le paiement, rien n'a été débité. Écris-nous : on règle ça avec toi.",
  auth: "Ta banque demande de valider ce paiement. Rien n'a été débité. Écris-nous : on t'aide à le finaliser.",
  busy: "Le service est très sollicité. Réessaie dans quelques minutes, rien n'a changé.",
  unknown: "Ça n'a pas pu être enregistré, rien n'a changé. Écris-nous si ça recommence : on s'en occupe.",
};

/** Classe une erreur Seal (message ou statut HTTP) dans un code que la page sait expliquer. */
function sealCode(err) {
  const msg = String((err && err.message) || '');
  const status = Number(err && err.seal && err.seal.status) || 0;
  if (/another billing attempt|within 1 day|already (been )?processed/i.test(msg)) return 'recent_charge';
  if (/authenticat|3d ?secure|challenge/i.test(msg)) return 'auth';
  if (/declin|insufficient|payment method|payment failed|card/i.test(msg)) return 'payment';
  if (status === 429 || status === 503 || /too many|rate limit|try again later/i.test(msg)) return 'busy';
  return 'unknown';
}

/** Réponse d'échec d'une action Seal : { ok:false, code, error } (texte français du code). */
const sealFailure = (err) => {
  const code = sealCode(err);
  return { ok: false, code, error: FR[code] };
};

/** Refus déjà écrits en français dans le serveur → code stable pour les autres langues. */
const CODES = new Map(Object.entries({
  // Portail « Mon abonnement »
  "L'abonnement n'est pas actif.": 'not_active',
  "Ton abonnement est en pause : reprends-le d'abord.": 'paused',
  'Aucune livraison à modifier.': 'no_delivery',
  'Aucune livraison à sauter.': 'no_delivery',
  'Aucune livraison à avancer.': 'no_delivery',
  'Aucune livraison à mettre en pause.': 'no_delivery',
  "Cette livraison est sautée : reprends-la d'abord.": 'skipped',
  'Cette livraison est déjà sautée.': 'already_skipped',
  "Cette livraison n'est pas sautée.": 'not_skipped',
  "L'abonnement n'est pas en pause.": 'not_paused',
  "Cette date n'est pas possible.": 'bad_date',
  'Date invalide.': 'bad_date',
  'Décalage non proposé.': 'bad_choice',
  'Durée de pause non proposée.': 'bad_choice',
  'Ce cadeau ne se choisit pas.': 'bad_choice',
  'Saveur inconnue.': 'bad_choice',
  // Adresse
  'Indique le prénom et le nom du destinataire.': 'addr_name',
  'Un des noms est trop long.': 'addr_name_long',
  "Indique l'adresse (numéro et rue).": 'addr_street',
  "L'adresse est trop longue.": 'addr_street_long',
  'Indique la ville.': 'addr_city',
  'Le code postal ne semble pas valide.': 'addr_zip',
  'Le numéro de téléphone ne semble pas valide.': 'addr_phone',
  // Formule et rituel (« Mes saveurs »)
  'Cette formule n’est pas disponible.': 'bad_choice',
  'Ce choix n’est pas disponible.': 'bad_choice',
  'Formule invalide.': 'bad_choice',
  'Choix invalide.': 'bad_choice',
  'Cet abonnement ne contient pas de recharge à composer.': 'no_recharge',
  'Cet abonnement ne contient pas de recharge RITUEL.': 'no_recharge',
  'Cet abonnement contient plusieurs recharges : contacte-nous pour changer de formule.': 'contact_us',
  'Cet abonnement contient plusieurs rituels : contacte-nous pour le modifier.': 'contact_us',
  'Cet abonnement contient aussi d’autres produits : contacte-nous pour changer sa formule.': 'contact_us',
  // Accès
  'Abonnement invalide.': 'not_found',
  'Abonnement introuvable.': 'not_found',
}));

const codeOf = (text) => CODES.get(String(text || '')) || 'refused';

/** Réponse de refus : { ok:false, code, error } en gardant le texte français tel quel. */
const refusal = (text) => ({ ok: false, code: codeOf(text), error: text });

module.exports = { FR, sealCode, sealFailure, codeOf, refusal, CODES };
