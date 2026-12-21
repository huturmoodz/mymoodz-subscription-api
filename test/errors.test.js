// Tests des codes d'erreur renvoyés aux pages « Mon abonnement » et « Mes saveurs », sans réseau.
process.env.SEAL_API_TOKEN = 'x';
process.env.KITS_CUSTOMER_SECRET = 'secret-test';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const express = require('express');

const errors = require('../core/portal/errors');
const seal = require('../core/kits/seal');
const actions = require('../core/portal/sealPortal');

const sealErr = (message, status = 422) => Object.assign(new Error(message), { seal: { status, body: { success: false, message } } });

test('sealCode : chaque refus de Seal devient un code que la page sait expliquer', () => {
  assert.equal(errors.sealCode(sealErr('Could not process this charge. Another billing attempt has run or will run within 1 day.')), 'recent_charge');
  assert.equal(errors.sealCode(sealErr('Customer authentication required (3D Secure)')), 'auth');
  assert.equal(errors.sealCode(sealErr('Payment failed: card declined')), 'payment');
  assert.equal(errors.sealCode(sealErr('Service unavailable', 503)), 'busy');
  assert.equal(errors.sealCode(sealErr('Something odd')), 'unknown');
  assert.equal(errors.sealCode(null), 'unknown');
});

test('aucun message d\'échec Seal ne propose de réessayer quelque chose qui ne peut pas marcher', () => {
  for (const code of ['recent_charge', 'payment', 'auth', 'unknown']) {
    assert.doesNotMatch(errors.FR[code], /réessaie dans un instant/i, code);
  }
  assert.match(errors.FR.recent_charge, /à partir de demain/);
});

test('refusal : garde le texte français et ajoute un code stable', () => {
  assert.deepEqual(errors.refusal("Ton abonnement est en pause : reprends-le d'abord."),
    { ok: false, code: 'paused', error: "Ton abonnement est en pause : reprends-le d'abord." });
  assert.equal(errors.codeOf('Le code postal ne semble pas valide.'), 'addr_zip');
  assert.equal(errors.codeOf('Texte inconnu'), 'refused');
});

function token(email) {
  const payload = Buffer.from(JSON.stringify({ c: 5, e: email, t: Math.floor(Date.now() / 1000) })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', 'secret-test').update(payload).digest('hex');
}

async function call(app, path, body) {
  const srv = http.createServer(app).listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token('a@b.fr') },
      body: JSON.stringify(body || {}),
    });
    return { status: r.status, json: await r.json() };
  } finally { srv.close(); }
}

test('« Je la veux maintenant » refusé par Seal dans les 24 h : code recent_charge, message clair', async () => {
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const sub = {
    id: 77, email: 'a@b.fr', status: 'ACTIVE', created_at: '2026-10-01T10:00:00Z',
    items: [{ title: 'Recharge ZÉRO Saveurs', variant_title: '1 Mois', quantity: 1, price: '48.90' }],
    billing_attempts: [{ id: 2, date: day(17), status: 'scheduled' }],
  };
  seal.getSubscription = async () => JSON.parse(JSON.stringify(sub));
  actions.processNow = async () => { throw sealErr('Could not process this charge. Another billing attempt has run or will run within 1 day.'); };
  const app = express(); app.use(express.json());
  app.use('/kits/portal', require('../core/portal/portalApi'));

  const r = await call(app, '/kits/portal/77/recevoir-maintenant');
  assert.equal(r.status, 502);
  assert.equal(r.json.code, 'recent_charge');
  assert.equal(r.json.error, errors.FR.recent_charge);

  // Refus du portail lui-même : même texte qu'avant, avec son code
  sub.billing_attempts[0].status = 'skipped';
  const r2 = await call(app, '/kits/portal/77/recevoir-maintenant');
  assert.equal(r2.status, 400);
  assert.equal(r2.json.code, 'no_delivery');
});
