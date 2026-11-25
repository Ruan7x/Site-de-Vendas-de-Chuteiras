import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../db.js";
import { createApp, withProductPreview } from "../app.js";
import { createRateLimiter, parseCookies, readSession, signSession } from "../security.js";
import { createMercadoPagoClient, verifySignature } from "../mercadopago.js";
import { loadConfig } from "../config.js";
import { derivePaymentState } from "../orders.js";

const TOKEN = "APP_USR-test-token";
const SECRET = "webhook-secret-xyz";
const quiet = { log() {}, warn() {}, error() {} };

/** Mercado Pago falso: guarda o "estado real" dos pagamentos e das preferências. */
async function startMock() {
  const state = { preferences: 0, payments: {}, failCreate: false, lastBody: null, down: false, pixCreated: 0, pixKeys: {}, lastPixBody: null, failPix: false };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (state.down) return req.socket.destroy();
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "invalid access token" });
      const url = new URL(req.url, "http://x");
      if (req.method === "POST" && url.pathname === "/checkout/preferences") {
        if (state.failCreate) return send(400, { message: "invalid_items", error: "bad_request" });
        state.preferences++;
        state.lastBody = JSON.parse(body);
        const n = state.preferences;
        const origin = `http://127.0.0.1:${server.address().port}`;
        return send(201, {
          id: `1234567-abcd-${n}`,
          init_point: `${origin}/pay?pref=${n}`,
          sandbox_init_point: `${origin}/sandbox-pay?pref=${n}`,
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/payments") {
        const idem = req.headers["x-idempotency-key"];
        if (!idem) return send(400, { message: "X-Idempotency-Key required" });
        if (state.failPix) return send(400, { message: "Collector user without key enabled for QR render", error: "bad_request" });
        if (state.pixKeys[idem]) return send(201, state.payments[state.pixKeys[idem]]); // mesma chave: mesmo pagamento
        const b = JSON.parse(body);
        state.lastPixBody = b;
        state.pixCreated++;
        const id = String(900000 + state.pixCreated);
        state.pixKeys[idem] = id;
        state.payments[id] = {
          id: Number(id), status: "pending", status_detail: "pending_waiting_transfer", payment_method_id: "pix",
          transaction_amount: b.transaction_amount, currency_id: "BRL", external_reference: b.external_reference,
          date_of_expiration: b.date_of_expiration, date_created: new Date(Date.now() + state.pixCreated).toISOString(),
          point_of_interaction: {
            type: "PIX",
            transaction_data: {
              qr_code: `00020126580014br.gov.bcb.pix-${id}`,
              qr_code_base64: Buffer.from(`fake-png-${id}`).toString("base64"),
              ticket_url: `https://www.mercadopago.com.br/payments/${id}/ticket`,
            },
          },
        };
        return send(201, state.payments[id]);
      }
      let m = url.pathname.match(/^\/v1\/payments\/(\d+)$/);
      if (m) return state.payments[m[1]] ? send(200, state.payments[m[1]]) : send(404, { message: "Payment not found" });
      if (url.pathname === "/v1/payments/search") {
        const ref = url.searchParams.get("external_reference");
        const results = Object.values(state.payments).filter((p) => p.external_reference === ref);
        return send(200, { paging: { total: results.length, limit: 30, offset: 0 }, results });
      }
      send(404, {});
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { state, server, url: `http://127.0.0.1:${server.address().port}` };
}

async function setup(extraEnv = {}) {
  const mock = await startMock();
  const config = loadConfig({
    PUBLIC_URL: "http://localhost:5173",
    WEBHOOK_BASE_URL: "https://hooks.example.com",
    MP_ACCESS_TOKEN: TOKEN,
    MP_WEBHOOK_SECRET: SECRET,
    MP_BASE_URL: mock.url,
    MP_PAY_HOSTS: "127.0.0.1",
    WHATSAPP_NUMBER: "5565999998888",
    ADMIN_PASSWORD: "s3cret-pass",
    SESSION_SECRET: "x".repeat(32),
    UPLOADS_DIR: path.join(os.tmpdir(), `tn-up-${Date.now()}-${Math.random()}`),
    FEEDBACK_UPLOADS_DIR: path.join(os.tmpdir(), `tn-fb-${Date.now()}-${Math.random()}`),
    ...extraEnv,
  });
  const db = openDb(":memory:");
  const mp = createMercadoPagoClient({ accessToken: config.mpAccessToken, baseUrl: mock.url });
  const app = createApp({ db, config, mp, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, headers: res.headers };
  };
  const close = () => {
    server.close();
    mock.server.close();
  };
  return { api, db, mock, config, close, base, app };
}

const key = () => crypto.randomBytes(16).toString("hex");
const hmac = (dataId, rid, ts, secret = SECRET) =>
  crypto.createHmac("sha256", secret).update(`id:${dataId};request-id:${rid};ts:${ts};`).digest("hex");

/** Envia um webhook como o Mercado Pago envia: id na query + x-signature + x-request-id. */
const hook = (t, paymentId, { signed = true, secret = SECRET, body } = {}) => {
  const rid = crypto.randomUUID();
  const ts = String(Date.now());
  const headers = { "x-request-id": rid };
  if (signed) headers["x-signature"] = `ts=${ts},v1=${hmac(paymentId, rid, ts, secret)}`;
  const payload = body ?? { action: "payment.updated", type: "payment", data: { id: String(paymentId) }, id: crypto.randomInt(1e9) };
  return t.api("POST", `/api/webhooks/mercadopago?data.id=${paymentId}&type=payment`, JSON.stringify(payload), headers);
};

let seq = 5000;
const payment = (ref, status, amount, extra = {}) => ({
  id: ++seq,
  external_reference: ref,
  status,
  status_detail: status === "approved" ? "accredited" : "pending_waiting_payment",
  currency_id: "BRL",
  transaction_amount: amount,
  date_created: new Date(Date.now() + seq).toISOString(),
  date_approved: status === "approved" ? "2026-10-28T20:00:00.000-04:00" : null,
  ...extra,
});
const put = (t, p) => (t.mock.state.payments[p.id] = p);

async function newOrder(t, items = [{ productId: "velocity-fg", size: 40, quantity: 2 }]) {
  const r = await t.api("POST", "/api/orders", { items, idempotencyKey: key() });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
const view = async (t, id, qs = "") => (await t.api("GET", `/api/orders/${id}${qs}`)).json;

test("assinatura x-signature: aceita a válida e recusa adulterada/ausente", () => {
  const rid = "req-1";
  const ts = "1704908010";
  const good = `ts=${ts},v1=${hmac("98765", rid, ts)}`;
  assert.equal(verifySignature({ signature: good, requestId: rid, dataId: "98765", secret: SECRET }), true);
  assert.equal(verifySignature({ signature: good, requestId: rid, dataId: "11111", secret: SECRET }), false);
  assert.equal(verifySignature({ signature: good, requestId: "outro", dataId: "98765", secret: SECRET }), false);
  assert.equal(verifySignature({ signature: good, requestId: rid, dataId: "98765", secret: "errado" }), false);
  assert.equal(verifySignature({ signature: undefined, requestId: rid, dataId: "98765", secret: SECRET }), false);
  assert.equal(verifySignature({ signature: "lixo", requestId: rid, dataId: "98765", secret: SECRET }), false);
  // data.id alfanumérico: a doc pede minúsculas
  const up = `ts=${ts},v1=${hmac("abc123", rid, ts)}`;
  assert.equal(verifySignature({ signature: up, requestId: rid, dataId: "ABC123", secret: SECRET }), true);
});

test("pedido: preço vem do servidor, preferência correta, validações e idempotência", async () => {
  const t = await setup();
  try {
    // o navegador tenta forçar preço/total: campos extras são ignorados
    const r = await t.api("POST", "/api/orders", {
      items: [{ productId: "velocity-fg", size: 40, quantity: 2, price: 1, unitCents: 1 }],
      total: 1,
      idempotencyKey: key(),
    });
    assert.equal(r.status, 201);
    assert.match(r.json.payUrl, /^http:\/\/127\.0\.0\.1:\d+\/pay\?pref=1$/); // init_point (não sandbox por padrão)
    const sent = t.mock.state.lastBody;
    assert.equal(sent.items[0].unit_price, 899.9); // R$ 899,90 do banco
    assert.equal(sent.items[0].quantity, 2);
    assert.equal(sent.items[0].currency_id, "BRL");
    assert.equal(sent.external_reference.length, 24);
    assert.equal(sent.back_urls.success, `http://localhost:5173/pedido/${sent.external_reference}`);
    assert.equal(sent.notification_url, "https://hooks.example.com/api/webhooks/mercadopago");
    assert.equal(sent.auto_return, undefined); // site em http: auto_return não é enviado
    assert.equal(sent.expires, true);
    const v = await view(t, r.json.publicId);
    assert.equal(v.total, 1799.8);
    // validações
    const bad = (items) => t.api("POST", "/api/orders", { items, idempotencyKey: key() });
    assert.equal((await bad([{ productId: "nao-existe", size: 40, quantity: 1 }])).status, 422);
    assert.equal((await bad([{ productId: "velocity-fg", size: 50, quantity: 1 }])).status, 422);
    assert.equal((await bad([{ productId: "velocity-fg", size: 40, quantity: 0 }])).status, 400);
    assert.equal((await bad([])).status, 400);
    // idempotência: mesma chave não cria 2º pedido nem 2ª preferência
    const k = key();
    const body = { items: [{ productId: "stealth-tf", size: 38, quantity: 1 }], idempotencyKey: k };
    const a = await t.api("POST", "/api/orders", body);
    const before = t.mock.state.preferences;
    const b = await t.api("POST", "/api/orders", body);
    assert.equal(a.json.publicId, b.json.publicId);
    assert.equal(t.mock.state.preferences, before);
    // id inválido / inexistente → 404
    assert.equal((await t.api("GET", "/api/orders/abc")).status, 404);
    assert.equal((await t.api("GET", `/api/orders/${"A".repeat(24)}`)).status, 404);
  } finally {
    t.close();
  }
});

test("site em https: auto_return; sempre usa init_point; webhook localhost não é enviado", async () => {
  const t = await setup({ PUBLIC_URL: "https://loja.example.com", WEBHOOK_BASE_URL: "", MP_USE_SANDBOX_CHECKOUT: "true" });
  try {
    const r = await newOrder(t);
    assert.equal(t.mock.state.lastBody.auto_return, "approved");
    assert.match(r.payUrl, /\/pay\?pref=/); // sandbox_init_point é ignorado mesmo se configurado
  } finally {
    t.close();
  }
  const t2 = await setup({ PUBLIC_URL: "http://localhost:5173", WEBHOOK_BASE_URL: "http://localhost:3001" });
  try {
    await newOrder(t2);
    assert.equal(t2.mock.state.lastBody.notification_url, undefined);
  } finally {
    t2.close();
  }
});

test("webhook: assinatura inválida/ausente é descartada; webhook sem pagamento real não confirma nada", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const ref = o.publicId;
    const real = put(t, payment(ref, "approved", 1799.8));
    const dbStatus = () => t.db.prepare("SELECT status FROM orders WHERE public_id=?").get(ref).status;
    assert.equal((await hook(t, real.id, { signed: false })).status, 401);
    assert.equal((await hook(t, real.id, { secret: "chave-errada" })).status, 401);
    assert.equal(dbStatus(), "AWAITING_PAYMENT"); // webhooks recusados não aplicaram nada
    // assinatura válida para um id que não existe na API (ex.: "Simular notificação" do painel): 200 e ignorado
    const sim = await hook(t, 123456);
    assert.equal(sim.status, 200);
    assert.equal(sim.json.status, "mercadopago_404");
    assert.equal(dbStatus(), "AWAITING_PAYMENT");
    // tópico que não é pagamento é ignorado
    const mo = await t.api("POST", "/api/webhooks/mercadopago?topic=merchant_order&id=1", "{}", {});
    assert.equal(mo.status, 401); // sem assinatura continua recusado
  } finally {
    t.close();
  }
});

test("pagamento aprovado: confirma pela API, libera WhatsApp com a mensagem correta, é idempotente e só vira REFUNDED", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const ref = o.publicId;
    const pay = put(t, payment(ref, "approved", 1799.8));
    const rid = crypto.randomUUID();
    const ts = String(Date.now());
    const raw = JSON.stringify({ action: "payment.updated", type: "payment", data: { id: String(pay.id) }, id: 42 });
    const send = () =>
      t.api("POST", `/api/webhooks/mercadopago?data.id=${pay.id}&type=payment`, raw, {
        "x-request-id": rid,
        "x-signature": `ts=${ts},v1=${hmac(pay.id, rid, ts)}`,
      });
    const r1 = await send();
    assert.equal(r1.status, 200);
    assert.equal(r1.json.status, "status:PAID");
    assert.equal((await send()).json.status, "duplicate"); // mesmo evento não é reprocessado
    const v = await view(t, ref);
    assert.equal(v.status, "PAID");
    const u = new URL(v.whatsappUrl);
    assert.equal(u.origin + u.pathname, "https://wa.me/5565999998888");
    const msg = u.searchParams.get("text");
    assert.match(msg, /Pedido: #TN-00001/);
    assert.match(msg, /• 2x Velocity FG – .+ \(Tam\. 40\)\n {3}Foto do modelo: http:\/\/localhost:5173\/produtos\/velocity-fg/);
    assert.match(msg, /Valor total: R\$ 1\.799,80/);
    assert.match(msg, /Pagamento: aprovado pelo Mercado Pago/);
    assert.equal(t.db.prepare("SELECT provider_payment_id p FROM orders").get().p, String(pay.id));
    // um evento posterior "recusado" de outra tentativa não regride um pedido pago
    const other = put(t, payment(ref, "rejected", 1799.8));
    await hook(t, other.id);
    assert.equal((await view(t, ref)).status, "PAID");
    assert.equal((await t.api("POST", `/api/orders/${ref}/retry`)).status, 409);
    // reembolso confirmado na API: PAID → REFUNDED e o WhatsApp deixa de ser liberado
    delete t.mock.state.payments[other.id];
    pay.status = "refunded";
    await hook(t, pay.id, { body: { action: "payment.updated", type: "payment", data: { id: String(pay.id) }, id: 43 } });
    const after = await view(t, ref);
    assert.equal(after.status, "REFUNDED");
    assert.equal(after.whatsappUrl, null);
  } finally {
    t.close();
  }
});

test("sem webhook (credenciais de teste): a página /pedido confirma sozinha pela busca por external_reference", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const ref = o.publicId;
    assert.equal((await view(t, ref)).status, "AWAITING_PAYMENT");
    put(t, payment(ref, "approved", 1799.8));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run(); // passa o intervalo mínimo entre consultas
    const v = await view(t, ref);
    assert.equal(v.status, "PAID");
    assert.ok(v.whatsappUrl);
    // pagamento de OUTRO pedido nunca confirma este
    const o2 = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    put(t, payment("referencia-de-outro-pedido", "approved", 559.9));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    assert.equal((await view(t, o2.publicId)).status, "AWAITING_PAYMENT");
  } finally {
    t.close();
  }
});

test("cliente pagou e fechou a página: o admin e a rotina confirmam o pedido sozinhos", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    put(t, payment(o.publicId, "approved", 1799.8));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    const list = await t.api("GET", "/api/admin/orders", undefined, await adminCookie(t));
    assert.equal(list.status, 200);
    assert.equal(t.db.prepare("SELECT status FROM orders WHERE public_id=?").get(o.publicId).status, "PAID");
    // a rotina periódica também confirma (pedido novo, sem ninguém abrir nada)
    const o2 = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    put(t, payment(o2.publicId, "approved", 559.9));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    await t.app.locals.orders.reconcilePending();
    assert.equal(t.db.prepare("SELECT status FROM orders WHERE public_id=?").get(o2.publicId).status, "PAID");
    // pendente sem pagamento continua pendente
    const o3 = await newOrder(t, [{ productId: "stealth-tf", size: 41, quantity: 1 }]);
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    await t.app.locals.orders.reconcilePending();
    assert.equal(t.db.prepare("SELECT status FROM orders WHERE public_id=?").get(o3.publicId).status, "AWAITING_PAYMENT");
  } finally {
    t.close();
  }
});

test("retorno do checkout: payment_id na URL é só dica e é conferido na API", async () => {
  const t = await setup();
  try {
    const a = await newOrder(t);
    const b = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    // dica apontando para um pagamento de outro pedido: ignorada
    const foreign = put(t, payment(b.publicId, "approved", 559.9));
    assert.equal((await view(t, a.publicId, `?payment_id=${foreign.id}`)).status, "AWAITING_PAYMENT");
    // dica válida: confirmado
    const mine = put(t, payment(a.publicId, "approved", 1799.8));
    assert.equal((await view(t, a.publicId, `?payment_id=${mine.id}`)).status, "PAID");
    // dica inexistente / malformada: sem efeito e sem erro
    const c = await newOrder(t, [{ productId: "aero-elite", size: 40, quantity: 1 }]);
    assert.equal((await view(t, c.publicId, "?payment_id=999999999")).status, "AWAITING_PAYMENT");
    assert.equal((await t.api("GET", `/api/orders/${c.publicId}?payment_id=../../x`)).status, 200);
  } finally {
    t.close();
  }
});

test("valor divergente ou moeda diferente nunca vira PAID", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    put(t, payment(o.publicId, "approved", 1));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    const v = await view(t, o.publicId);
    assert.equal(v.status, "VERIFICATION_ERROR");
    assert.equal(v.whatsappUrl, null);
    assert.equal(v.canRetry, false);
    const o2 = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    put(t, payment(o2.publicId, "approved", 559.9, { currency_id: "USD" }));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    assert.notEqual((await view(t, o2.publicId)).status, "PAID");
  } finally {
    t.close();
  }
});

test("pendente, em análise, recusado e cancelado: estados corretos e nova tentativa no MESMO pedido", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const ref = o.publicId;
    const refresh = async () => {
      t.db.prepare("UPDATE orders SET last_checked_at=0").run();
      return view(t, ref);
    };
    const p1 = put(t, payment(ref, "pending", 1799.8)); // Pix/boleto gerado
    assert.equal((await refresh()).status, "AWAITING_PAYMENT");
    p1.status = "in_process";
    assert.equal((await refresh()).status, "IN_ANALYSIS");
    p1.status = "rejected";
    let v = await refresh();
    assert.equal(v.status, "DECLINED");
    assert.equal(v.canRetry, true);
    const before = t.mock.state.preferences;
    const rr = await t.api("POST", `/api/orders/${ref}/retry`);
    assert.equal(rr.status, 200);
    assert.equal(rr.json.publicId, ref);
    assert.match(rr.json.payUrl, /pay\?pref=2$/);
    assert.equal(t.mock.state.preferences, before + 1);
    assert.equal(t.mock.state.lastBody.external_reference, ref); // mesma referência
    // retry de pedido que não falhou → 409
    assert.equal((await t.api("POST", `/api/orders/${ref}/retry`)).status, 409);
    // segunda tentativa aprovada: vira PAID mesmo existindo uma tentativa recusada antes
    put(t, payment(ref, "approved", 1799.8));
    assert.equal((await refresh()).status, "PAID");
    // cancelado e expirado
    const o2 = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    put(t, payment(o2.publicId, "cancelled", 559.9));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    assert.equal((await view(t, o2.publicId)).status, "CANCELED");
    const o3 = await newOrder(t, [{ productId: "aero-elite", size: 40, quantity: 1 }]);
    put(t, payment(o3.publicId, "cancelled", 1399.9, { status_detail: "expired" }));
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    assert.equal((await view(t, o3.publicId)).status, "EXPIRED");
  } finally {
    t.close();
  }
});

test("link de pagamento expirado sem nenhum pagamento vira EXPIRED e permite tentar de novo", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    t.db.prepare("UPDATE orders SET checkout_expires_at=?, last_checked_at=0").run(new Date(Date.now() - 1000).toISOString());
    const v = await view(t, o.publicId);
    assert.equal(v.status, "EXPIRED");
    assert.equal(v.canRetry, true);
  } finally {
    t.close();
  }
});

test("falha ao criar a preferência: pedido em ERROR, mesma chave tenta de novo sem duplicar; Mercado Pago fora do ar no webhook → 503", async () => {
  const t = await setup();
  try {
    t.mock.state.failCreate = true;
    const k = key();
    const body = { items: [{ productId: "velocity-fg", size: 40, quantity: 1 }], idempotencyKey: k };
    const r = await t.api("POST", "/api/orders", body);
    assert.equal(r.status, 502);
    assert.ok(!JSON.stringify(r.json).includes(TOKEN));
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM orders").get().c, 1);
    t.mock.state.failCreate = false;
    const r2 = await t.api("POST", "/api/orders", body);
    assert.equal(r2.status, 201);
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM orders").get().c, 1);
    // Mercado Pago indisponível ao verificar o webhook → 503 (ele reenvia), sem marcar nada
    t.mock.state.down = true;
    const h = await hook(t, 777777);
    assert.equal(h.status, 503);
    t.mock.state.down = false;
    assert.equal((await view(t, r2.json.publicId)).status, "AWAITING_PAYMENT");
  } finally {
    t.close();
  }
});

// PNG mínimo válido (assinatura) para os testes de upload
const png = (extra = 32) =>
  "data:image/png;base64," + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(extra, 1)]).toString("base64");
const jpg = () => "data:image/jpeg;base64," + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]).toString("base64");

async function adminCookie(t) {
  const login = await t.api("POST", "/api/admin/login", { password: "s3cret-pass" });
  assert.equal(login.status, 200);
  return { cookie: login.headers.get("set-cookie").split(";")[0] };
}

test("feedback: valida, grava com modelo e fotos, antispam; fotos só o admin vê", async () => {
  const t = await setup();
  try {
    const ok = { rating: 5, comment: "Atendimento excelente!", name: "Thiago", email: "t@exemplo.com", model: "Velocity FG", elapsedMs: 8000 };
    const first = await t.api("POST", "/api/feedback", { ...ok, images: [png(), jpg()] });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const row = t.db.prepare("SELECT * FROM feedback").get();
    assert.equal(row.rating, 5);
    assert.equal(row.name, "Thiago");
    assert.equal(row.model, "Velocity FG");
    assert.ok(row.created_at);
    const names = JSON.parse(row.images);
    assert.equal(names.length, 2);
    assert.match(names[0], /^[0-9a-f]{24}\.png$/);
    assert.match(names[1], /^[0-9a-f]{24}\.jpg$/);
    assert.ok(fs.existsSync(path.join(t.config.feedbackDir, names[0])));
    // as fotos NÃO ficam em /uploads (público)
    assert.equal((await t.api("GET", `/uploads/${names[0]}`)).status, 404);
    // sem login, não há como ver foto nem lista
    assert.equal((await t.api("GET", `/api/admin/feedback-images/${names[0]}`)).status, 401);
    assert.equal((await t.api("GET", "/api/admin/feedback")).status, 401);
    // com login: lista traz modelo e URLs das fotos; a foto é entregue
    const cookie = await adminCookie(t);
    const list = (await t.api("GET", "/api/admin/feedback", undefined, cookie)).json.feedback[0];
    assert.equal(list.model, "Velocity FG");
    assert.deepEqual(list.images, names.map((n) => `/api/admin/feedback-images/${n}`));
    const img = await fetch(t.base + list.images[0], { headers: cookie });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    // path traversal / nome inválido
    assert.equal((await t.api("GET", "/api/admin/feedback-images/..%2F..%2Fetc%2Fpasswd", undefined, cookie)).status, 404);
    assert.equal((await t.api("GET", "/api/admin/feedback-images/" + "0".repeat(24) + ".png", undefined, cookie)).status, 404);

    // validações dos campos
    assert.equal((await t.api("POST", "/api/feedback", { ...ok, rating: 6 })).status, 400);
    assert.equal((await t.api("POST", "/api/feedback", { ...ok, rating: 0 })).status, 400);
    assert.equal((await t.api("POST", "/api/feedback", { ...ok, comment: "ok" })).status, 400);
    assert.equal((await t.api("POST", "/api/feedback", { ...ok, email: "invalido" })).status, 400);
    assert.equal((await t.api("POST", "/api/feedback", { rating: 4, comment: "Sem nome, modelo nem foto" })).status, 201);
    // fotos inválidas: mais de 3, falso PNG (texto), tipo não permitido, grande demais — nada é gravado
    const filesBefore = fs.readdirSync(t.config.feedbackDir).length;
    const rowsBefore = t.db.prepare("SELECT COUNT(*) c FROM feedback").get().c;
    const c = (extra) => ({ ...ok, comment: `tentativa ${Math.random()}`, ...extra });
    assert.equal((await t.api("POST", "/api/feedback", c({ images: [png(), png(), png(), png()] }))).status, 400);
    const fake = "data:image/png;base64," + Buffer.from("<script>alert(1)</script>").toString("base64");
    assert.equal((await t.api("POST", "/api/feedback", c({ images: [png(), fake] }))).status, 422);
    assert.equal((await t.api("POST", "/api/feedback", c({ images: ["data:image/svg+xml;base64," + Buffer.from("<svg/>").toString("base64")] }))).status, 422);
    assert.equal((await t.api("POST", "/api/feedback", c({ images: [png(3 * 1024 * 1024)] }))).status, 422);
    assert.equal(fs.readdirSync(t.config.feedbackDir).length, filesBefore);
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM feedback").get().c, rowsBefore);
    // honeypot: finge sucesso mas não grava; rápido demais: 429
    assert.equal((await t.api("POST", "/api/feedback", c({ website: "http://spam" }))).status, 201);
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM feedback").get().c, rowsBefore);
    assert.equal((await t.api("POST", "/api/feedback", c({ elapsedMs: 100 }))).status, 429);
    // duplicado não grava de novo
    await t.api("POST", "/api/feedback", ok);
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM feedback").get().c, rowsBefore);
    // limite por IP (5 envios válidos/h)
    let last;
    for (let i = 0; i < 6; i++) last = await t.api("POST", "/api/feedback", { ...ok, comment: `comentario ${i} longo` });
    assert.equal(last.status, 429);
    // a lista pública existe, mas nunca mostra e-mail
    const pub = await t.api("GET", "/api/feedback?limit=24");
    assert.equal(pub.status, 200);
    assert.ok(pub.json.reviews.length > 0);
    assert.ok(pub.json.reviews.every((r) => !("email" in r)));
    assert.ok(!JSON.stringify(pub.json).includes("@exemplo.com"));
  } finally {
    t.close();
  }
});

test("admin: login no servidor, CRUD de produtos, upload validado, preço novo vale no pedido", async () => {
  const t = await setup();
  try {
    assert.equal((await t.api("POST", "/api/admin/products", {})).status, 401);
    assert.equal((await t.api("GET", "/api/admin/orders")).status, 401);
    assert.equal((await t.api("POST", "/api/admin/login", { password: "errada" })).status, 401);
    assert.equal((await t.api("POST", "/api/admin/login", { password: "s3cret-pass" }, { origin: "http://evil.com" })).status, 403);
    const login = await t.api("POST", "/api/admin/login", { password: "s3cret-pass" });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = { cookie: setCookie.split(";")[0] };
    const created = await t.api("POST", "/api/admin/products", { name: "Nova Chuteira", category: "Campo", price: 500, sizes: [40, 41], imageData: png() }, cookie);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.match(created.json.image, /^\/uploads\/[0-9a-f]{24}\.png$/);
    assert.equal(created.json.id, "nova-chuteira");
    const base = { name: "X", category: "Campo", price: 5, sizes: [40] };
    assert.equal((await t.api("POST", "/api/admin/products", { ...base, imageData: "data:image/png;base64," + Buffer.from("<script>").toString("base64") }, cookie)).status, 422);
    assert.equal((await t.api("POST", "/api/admin/products", { ...base, image: "/a.png" }, { ...cookie, origin: "http://evil.com" })).status, 403);
    assert.equal((await t.api("POST", "/api/admin/products", { ...base, image: "http://x.com/a.png" }, cookie)).status, 422);
    const upd = await t.api("PUT", "/api/admin/products/nova-chuteira", { name: "Nova Chuteira", category: "Campo", price: 650.5, sizes: [39, 40], image: created.json.image }, cookie);
    assert.equal(upd.json.price, 650.5);
    assert.deepEqual(upd.json.sizes, [39, 40]);
    assert.equal((await t.api("GET", "/api/products")).json.products.find((p) => p.id === "nova-chuteira").price, 650.5);
    await t.api("POST", "/api/orders", { items: [{ productId: "nova-chuteira", size: 39, quantity: 1 }], idempotencyKey: key() });
    assert.equal(t.mock.state.lastBody.items[0].unit_price, 650.5);
    assert.equal((await t.api("POST", "/api/orders", { items: [{ productId: "nova-chuteira", size: 41, quantity: 1 }], idempotencyKey: key() })).status, 422);
    assert.equal((await t.api("DELETE", "/api/admin/products/nova-chuteira", undefined, cookie)).status, 200);
    assert.equal((await t.api("GET", "/api/products")).json.products.some((p) => p.id === "nova-chuteira"), false);
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, cookie)).status, 200);
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, { cookie: cookie.cookie.slice(0, -3) + "abc" })).status, 401);
  } finally {
    t.close();
  }
});

test("banco antigo (PagBank/feedback sem modelo) é migrado sem perder dados", async () => {
  const Database = (await import("better-sqlite3")).default;
  const file = path.join(os.tmpdir(), `tn-old-${Date.now()}.db`);
  const old = new Database(file);
  old.exec(`
    CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE, reference_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT UNIQUE, user_id TEXT, status TEXT NOT NULL, total_cents INTEGER NOT NULL, items_json TEXT NOT NULL,
      pagbank_checkout_id TEXT, pagbank_pay_url TEXT, pagbank_order_id TEXT, pagbank_charge_id TEXT, checkout_expires_at TEXT,
      last_error TEXT, last_checked_at INTEGER NOT NULL DEFAULT 0, paid_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX idx_orders_pb_order ON orders(pagbank_order_id);
    CREATE TABLE feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, rating INTEGER NOT NULL, comment TEXT NOT NULL, name TEXT, email TEXT, ip_hash TEXT, created_at TEXT NOT NULL);
    INSERT INTO orders (public_id,reference_id,status,total_cents,items_json,pagbank_order_id,created_at,updated_at) VALUES ('p1','p1','PAID',100,'[]','ORDE_X','t','t');
    INSERT INTO feedback (rating,comment,created_at) VALUES (4,'antigo','t');
  `);
  old.close();
  const db = openDb(file);
  assert.equal(db.prepare("SELECT provider_payment_id p FROM orders").get().p, "ORDE_X");
  assert.equal(db.prepare("SELECT model, images FROM feedback").get().images, "[]");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM products").get().c, 5);
  db.close();
  fs.rmSync(file, { force: true });
});

test("sem MP_ACCESS_TOKEN o checkout fica desativado (sem simulação)", async () => {
  const config = loadConfig({ MP_ACCESS_TOKEN: "", ADMIN_PASSWORD: "x" });
  const db = openDb(":memory:");
  const app = createApp({ db, config, mp: createMercadoPagoClient({ accessToken: "", baseUrl: "http://127.0.0.1:1" }), log: quiet });
  const s = await new Promise((r) => {
    const x = app.listen(0, "127.0.0.1", () => r(x));
  });
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ productId: "velocity-fg", size: 40, quantity: 1 }], idempotencyKey: key() }),
  });
  assert.equal(res.status, 503);
  const wh = await fetch(`http://127.0.0.1:${s.address().port}/api/webhooks/mercadopago?data.id=1&type=payment`, { method: "POST", body: "{}" });
  assert.equal(wh.status, 503);
  s.close();
});

test("página do produto: prévia do link (Open Graph) com foto, nome e preço do modelo", () => {
  const html = `<html><head>
    <title>TN Sports</title>
    <meta property="og:title" content="TN Sports" />
    <meta
      property="og:description"
      content="genérico"
    />
  </head><body></body></html>`;
  const out = withProductPreview(
    html,
    { id: "velocity-fg", name: 'Velocity "FG"', colorway: "Branco / Laranja", category: "Campo", price: 899.9, image: "/products/velocity-fg.jpg" },
    "https://loja.example.com",
  );
  assert.match(out, /<meta property="og:image" content="https:\/\/loja\.example\.com\/products\/velocity-fg\.jpg" \/>/);
  assert.match(out, /<meta property="og:url" content="https:\/\/loja\.example\.com\/produtos\/velocity-fg" \/>/);
  assert.match(out, /<title>Velocity &quot;FG&quot; – Branco \/ Laranja \| TN Sports<\/title>/);
  assert.match(out, /R\$\s899,90/);
  assert.doesNotMatch(out, /genérico/); // metatags genéricas trocadas, sem duplicar
  assert.equal(out.match(/og:title/g).length, 1);
  // imagem já absoluta (ex.: URL externa) é mantida
  const ext = withProductPreview(html, { id: "x", name: "X", colorway: "Y", category: "Society", price: 1, image: "https://cdn.example.com/a.jpg" }, "https://loja.example.com");
  assert.match(ext, /content="https:\/\/cdn\.example\.com\/a\.jpg"/);
});

test("admin altera o status do pedido à mão (ex.: pagamento em dinheiro)", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const id = t.db.prepare("SELECT id FROM orders WHERE public_id=?").get(o.publicId).id;
    const path = `/api/admin/orders/${id}/status`;
    // sem login: bloqueado
    assert.equal((await t.api("PATCH", path, JSON.stringify({ status: "PAID" }), {})).status, 401);
    const cookie = await adminCookie(t);
    // status inválido
    assert.equal((await t.api("PATCH", path, JSON.stringify({ status: "QUALQUER" }), cookie)).status, 400);
    assert.equal((await t.api("PATCH", "/api/admin/orders/999999/status", JSON.stringify({ status: "PAID" }), cookie)).status, 404);
    // marca como pago
    const r = await t.api("PATCH", path, JSON.stringify({ status: "PAID" }), cookie);
    assert.equal(r.status, 200);
    assert.equal(r.json.order.status, "PAID");
    assert.equal(r.json.order.manualStatus, true);
    const row = t.db.prepare("SELECT status, paid_at, manual_status FROM orders WHERE id=?").get(id);
    assert.equal(row.status, "PAID");
    assert.ok(row.paid_at);
    assert.equal(row.manual_status, 1);
    assert.equal(t.db.prepare("SELECT outcome FROM payment_events WHERE source='admin' AND order_id=?").get(id).outcome, "AWAITING_PAYMENT->PAID");
    // a página do pedido libera o WhatsApp
    const v = await t.api("GET", `/api/orders/${o.publicId}`);
    assert.equal(v.json.status, "PAID");
    assert.ok(v.json.whatsappUrl);
    // a conferência automática não mexe em pedido marcado à mão como pago
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    await t.app.locals.orders.reconcilePending();
    assert.equal(t.db.prepare("SELECT status FROM orders WHERE id=?").get(id).status, "PAID");
    // e pode voltar atrás (ex.: marcado por engano)
    const back = await t.api("PATCH", path, JSON.stringify({ status: "CANCELED" }), cookie);
    assert.equal(back.json.order.status, "CANCELED");
  } finally {
    t.close();
  }
});

test("cores: admin cadastra cores com foto própria; cliente escolhe a cor e ela vai ao pedido, ao Mercado Pago e ao WhatsApp", async () => {
  const t = await setup();
  try {
    const cookie = await adminCookie(t);
    const created = await t.api(
      "POST",
      "/api/admin/products",
      {
        name: "Tri Color FG", category: "Campo", price: 300, sizes: [40, 41], imageData: png(),
        colors: [{ name: "Preto / Ouro", imageData: png(64) }, { name: "Branco / Azul" }],
      },
      cookie,
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const prod = created.json;
    assert.equal(prod.colorway, "Preto / Ouro");
    assert.equal(prod.colors.length, 2);
    assert.match(prod.colors[0].image, /^\/uploads\/[0-9a-f]{24}\.png$/);
    assert.notEqual(prod.colors[0].image, prod.image);
    assert.equal(prod.colors[1].image, prod.image); // sem foto própria: usa a principal
    // nomes repetidos são recusados
    const dup = await t.api("POST", "/api/admin/products", { name: "Dup", category: "Campo", price: 1, sizes: [40], imageData: png(), colors: [{ name: "Azul" }, { name: "azul" }] }, cookie);
    assert.equal(dup.status, 422);
    // editar mantendo a foto da cor (o painel reenvia o caminho já salvo)
    const upd = await t.api("PUT", `/api/admin/products/${prod.id}`, { name: "Tri Color FG", category: "Campo", price: 300, sizes: [40, 41], image: prod.image, colors: [{ name: "Preto / Ouro", image: prod.colors[0].image }, { name: "Branco / Azul", image: prod.image }] }, cookie);
    assert.equal(upd.status, 200);
    assert.equal(upd.json.colors[0].image, prod.colors[0].image);
    assert.equal(upd.json.colors[1].image, prod.image);

    // produto com várias cores exige a cor; cor inexistente é recusada
    const noColor = await t.api("POST", "/api/orders", { items: [{ productId: prod.id, size: 40, quantity: 1 }], idempotencyKey: key() });
    assert.equal(noColor.status, 422);
    assert.equal(noColor.json.error, "color_required");
    const badColor = await t.api("POST", "/api/orders", { items: [{ productId: prod.id, size: 40, quantity: 1, color: "Rosa" }], idempotencyKey: key() });
    assert.equal(badColor.json.error, "color_unavailable");

    // cores diferentes do mesmo tamanho são itens separados
    const o = await newOrder(t, [
      { productId: prod.id, size: 40, quantity: 1, color: "Branco / Azul" },
      { productId: prod.id, size: 40, quantity: 1, color: "Preto / Ouro" },
    ]);
    const titles = t.mock.state.lastBody.items.map((i) => i.title).sort();
    assert.deepEqual(titles, ["Tri Color FG – Branco / Azul (Tam. 40)", "Tri Color FG – Preto / Ouro (Tam. 40)"]);
    const row = t.db.prepare("SELECT id, items_json FROM orders WHERE public_id=?").get(o.publicId);
    assert.deepEqual(JSON.parse(row.items_json).map((i) => i.color).sort(), ["Branco / Azul", "Preto / Ouro"]);

    // marcado como pago: a mensagem traz a cor e o link da foto daquela cor
    await t.api("PATCH", `/api/admin/orders/${row.id}/status`, { status: "PAID" }, cookie);
    const v = await view(t, o.publicId);
    assert.deepEqual(v.items.map((i) => i.color).sort(), ["Branco / Azul", "Preto / Ouro"]);
    const msg = new URL(v.whatsappUrl).searchParams.get("text");
    assert.match(msg, /• 1x Tri Color FG – Preto \/ Ouro \(Tam\. 40\)\n {3}Foto do modelo: http:\/\/localhost:5173\/produtos\/tri-color-fg\?cor=Preto%20%2F%20Ouro/);

    // produto de uma cor só (antigo) continua funcionando sem enviar a cor
    const single = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    const sRow = t.db.prepare("SELECT items_json FROM orders WHERE public_id=?").get(single.publicId);
    assert.equal(JSON.parse(sRow.items_json)[0].color, "Preto Total");

    // prévia do link com ?cor= mostra a foto da cor
    const html = withProductPreview("<html><head><title>x</title></head></html>", upd.json, "https://loja.example.com", "Preto / Ouro");
    assert.match(html, new RegExp(`og:image" content="https://loja\\.example\\.com${upd.json.colors[0].image.replace(/\./g, "\\.")}"`));
    assert.match(html, /og:url" content="https:\/\/loja\.example\.com\/produtos\/tri-color-fg\?cor=Preto%20%2F%20Ouro"/);
  } finally {
    t.close();
  }
});

test("admin exclui pedido; webhook repetido do mesmo pagamento continua ignorado", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const id = t.db.prepare("SELECT id FROM orders WHERE public_id=?").get(o.publicId).id;
    assert.equal((await t.api("DELETE", `/api/admin/orders/${id}`)).status, 401); // sem login
    const cookie = await adminCookie(t);
    await t.api("PATCH", `/api/admin/orders/${id}/status`, { status: "PAID" }, cookie); // gera um evento ligado ao pedido
    const del = await t.api("DELETE", `/api/admin/orders/${id}`, undefined, cookie);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.number, "TN-00001");
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM orders").get().n, 0);
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM payment_events WHERE order_id IS NULL AND source='admin'").get().n, 1);
    assert.equal((await t.api("GET", `/api/orders/${o.publicId}`)).status, 404);
    assert.equal((await t.api("DELETE", `/api/admin/orders/${id}`, undefined, cookie)).status, 404);
    const list = await t.api("GET", "/api/admin/orders", undefined, cookie);
    assert.deepEqual(list.json.orders, []);
  } finally {
    t.close();
  }
});

test("Pix dentro do site: gera QR, reaproveita, confirma o pagamento e libera o WhatsApp", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const path = `/api/orders/${o.publicId}/pix`;
    // e-mail é obrigatório e validado
    assert.equal((await t.api("POST", path, { email: "nao-e-email" })).status, 400);
    const r = await t.api("POST", path, { email: "Cliente@Exemplo.com " });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.pix.qrCode, /^00020126580014br\.gov\.bcb\.pix-9/);
    assert.equal(r.json.pix.hasImage, true);
    const sent = t.mock.state.lastPixBody;
    assert.equal(sent.payment_method_id, "pix");
    assert.equal(sent.transaction_amount, 1799.8); // valor do servidor
    assert.equal(sent.payer.email, "cliente@exemplo.com");
    assert.equal(sent.external_reference, t.db.prepare("SELECT reference_id r FROM orders WHERE public_id=?").get(o.publicId).r);
    assert.match(sent.date_of_expiration, /\+00:00$/);
    // clicar de novo / recarregar: o mesmo Pix (não cria outro pagamento)
    const again = await t.api("POST", path, { email: "outro@exemplo.com" });
    assert.equal(again.json.pix.qrCode, r.json.pix.qrCode);
    assert.equal(t.mock.state.pixCreated, 1);
    // a página do pedido mostra o Pix e a imagem do QR
    let v = await view(t, o.publicId);
    assert.equal(v.status, "AWAITING_PAYMENT");
    assert.equal(v.pix.qrCode, r.json.pix.qrCode);
    const png = await fetch(`${t.base}/api/orders/${o.publicId}/pix.png`);
    assert.equal(png.status, 200);
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await png.arrayBuffer()).toString(), "fake-png-900001");
    // cliente paga no app do banco: a consulta confirma e libera o WhatsApp
    t.mock.state.payments["900001"].status = "approved";
    t.mock.state.payments["900001"].status_detail = "accredited";
    t.db.prepare("UPDATE orders SET last_checked_at=0").run();
    v = await view(t, o.publicId);
    assert.equal(v.status, "PAID");
    assert.ok(v.whatsappUrl);
    assert.equal(v.pix, null); // pago: não mostra mais o QR
    assert.equal((await fetch(`${t.base}/api/orders/${o.publicId}/pix.png`)).status, 404);
    // pedido pago não gera outro Pix
    assert.equal((await t.api("POST", path, { email: "c@exemplo.com" })).status, 409);
  } finally {
    t.close();
  }
});

test("Pix: Pix expirado volta como EXPIRED e pode ser gerado de novo; falha do Mercado Pago dá erro claro", async () => {
  const t = await setup();
  try {
    const o = await newOrder(t);
    const path = `/api/orders/${o.publicId}/pix`;
    const first = await t.api("POST", path, { email: "c@exemplo.com" });
    // o Pix venceu sem pagamento
    Object.assign(t.mock.state.payments["900001"], { status: "cancelled", status_detail: "expired" });
    t.db.prepare("UPDATE orders SET last_checked_at=0, pix_expires_at=?").run(new Date(Date.now() - 1000).toISOString());
    const v = await view(t, o.publicId);
    assert.equal(v.status, "EXPIRED");
    assert.equal(v.pix, null);
    // gera um novo Pix (nova tentativa, nova chave de idempotência)
    const second = await t.api("POST", path, { email: "c@exemplo.com" });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.notEqual(second.json.pix.qrCode, first.json.pix.qrCode);
    assert.equal(t.mock.state.pixCreated, 2);
    assert.equal((await view(t, o.publicId)).status, "AWAITING_PAYMENT");
    // cartão/boleto: devolve um link válido da página do Mercado Pago
    const card = await t.api("POST", `/api/orders/${o.publicId}/card`);
    assert.equal(card.status, 200);
    assert.match(card.json.payUrl, /\/pay\?pref=/);
    // Mercado Pago recusa gerar (ex.: conta sem chave Pix)
    const o2 = await newOrder(t, [{ productId: "stealth-tf", size: 40, quantity: 1 }]);
    t.mock.state.failPix = true;
    const bad = await t.api("POST", `/api/orders/${o2.publicId}/pix`, { email: "c@exemplo.com" });
    assert.equal(bad.status, 422);
    assert.match(bad.json.message, /não aceitou gerar o Pix/);
  } finally {
    t.close();
  }
});

test("estado do pedido: Pix válido vale mais que tentativa anterior recusada/vencida", () => {
  const base = { currency_id: "BRL", transaction_amount: 100 };
  const old = { ...base, id: 1, status: "rejected", date_created: "2026-01-01T10:00:00Z" };
  const exp = { ...base, id: 2, status: "cancelled", status_detail: "expired", date_created: "2026-01-01T12:00:00Z" };
  const pix = { ...base, id: 3, status: "pending", date_created: "2026-01-01T11:00:00Z" };
  assert.equal(derivePaymentState([old, exp, pix], 10000).status, "AWAITING_PAYMENT");
  assert.equal(derivePaymentState([old, exp], 10000).status, "EXPIRED"); // sem nada em andamento: vale o mais recente
  assert.equal(derivePaymentState([pix, { ...base, id: 4, status: "in_process" }], 10000).status, "IN_ANALYSIS");
  assert.equal(derivePaymentState([exp, { ...base, id: 5, status: "approved" }], 10000).status, "PAID");
});

test("avaliações públicas: aparecem para todos sem e-mail; admin oculta (some com as fotos) e exclui", async () => {
  const t = await setup();
  try {
    const send = (extra) =>
      t.api("POST", "/api/feedback", { rating: 5, comment: "Chuteira excelente, chegou rápido!", elapsedMs: 5000, ...extra });
    const mine = await send({ name: "Thiago", email: "t@exemplo.com", model: "Velocity FG", images: [png()] });
    assert.equal(mine.status, 201);
    const r = mine.json.review;
    assert.equal(r.name, "Thiago");
    assert.equal(r.model, "Velocity FG");
    assert.equal(r.email, undefined); // e-mail nunca sai
    assert.match(r.images[0], /^\/api\/feedback-images\/[0-9a-f]{24}\.png$/);
    await t.api("POST", "/api/feedback", { rating: 3, comment: "Bom, mas poderia ter mais tamanhos.", elapsedMs: 5000 }, { "x-forwarded-for": "1.2.3.4" });

    const list = await t.api("GET", "/api/feedback?limit=1");
    assert.equal(list.status, 200);
    assert.equal(list.json.reviews.length, 1);
    assert.equal(list.json.hasMore, true);
    assert.equal(list.json.summary.count, 2);
    assert.equal(list.json.summary.average, 4);
    assert.ok(!JSON.stringify(list.json).includes("t@exemplo.com"));
    const all = (await t.api("GET", "/api/feedback")).json.reviews;
    assert.equal(all.length, 2);
    assert.equal(all.find((x) => x.name === null).comment, "Bom, mas poderia ter mais tamanhos."); // sem nome: null

    // foto pública enquanto a avaliação está visível
    const img = await fetch(t.base + r.images[0]);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("x-content-type-options"), "nosniff");
    // tentativa de sair da pasta: nunca devolve o arquivo do sistema
    const trav = await fetch(`${t.base}/api/feedback-images/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(trav.status, 404);
    assert.ok(!(await trav.text()).includes("root:"));
    assert.equal((await fetch(`${t.base}/api/feedback-images/${"a".repeat(24)}.png`)).status, 404);

    // moderação
    assert.equal((await t.api("PATCH", `/api/admin/feedback/${r.id}`, { hidden: true })).status, 401);
    const cookie = await adminCookie(t);
    assert.equal((await t.api("PATCH", `/api/admin/feedback/${r.id}`, { hidden: true }, cookie)).status, 200);
    assert.equal((await t.api("GET", "/api/feedback")).json.summary.count, 1);
    assert.equal((await fetch(t.base + r.images[0])).status, 404); // oculta: foto sai do ar
    const adminList = (await t.api("GET", "/api/admin/feedback", undefined, cookie)).json.feedback;
    assert.equal(adminList.find((x) => x.id === r.id).hidden, true);
    // excluir apaga a avaliação e o arquivo da foto
    const file = path.join(t.config.feedbackDir, r.images[0].split("/").pop());
    assert.ok(fs.existsSync(file));
    assert.equal((await t.api("DELETE", `/api/admin/feedback/${r.id}`, undefined, cookie)).status, 200);
    await new Promise((res) => setTimeout(res, 50));
    assert.ok(!fs.existsSync(file));
    assert.equal((await t.api("GET", "/api/admin/feedback", undefined, cookie)).json.feedback.length, 1);
  } finally {
    t.close();
  }
});

// =====================================================================================
// Segurança: tentativas reais de ataque contra a API
// =====================================================================================

const tables = (t) => t.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);

test("segurança: injeção SQL em todas as entradas não altera nem vaza o banco", async () => {
  const t = await setup();
  try {
    const before = tables(t);
    const products = t.db.prepare("SELECT COUNT(*) n FROM products").get().n;
    const payloads = ["' OR '1'='1", "1; DROP TABLE orders;--", "'); DELETE FROM products;--", "\" OR 1=1 --", "x' UNION SELECT email FROM feedback--"];
    for (const p of payloads) {
      const enc = encodeURIComponent(p);
      // pedido público, pix e cartão
      assert.equal((await t.api("GET", `/api/orders/${enc}`)).status, 404);
      assert.equal((await t.api("POST", `/api/orders/${enc}/pix`, { email: "a@b.com" })).status, 404);
      assert.equal((await t.api("POST", `/api/orders/${enc}/card`)).status, 404);
      // criação de pedido com produto/cor maliciosos
      const o = await t.api("POST", "/api/orders", { items: [{ productId: p, size: 40, quantity: 1 }], idempotencyKey: key() });
      assert.ok([400, 422].includes(o.status), `produto ${p}: ${o.status}`);
      const c = await t.api("POST", "/api/orders", { items: [{ productId: "velocity-fg", size: 40, quantity: 1, color: p.slice(0, 40) }], idempotencyKey: key() });
      assert.ok([400, 422].includes(c.status), `cor ${p}: ${c.status}`);
      // paginação das avaliações e fotos
      assert.equal((await t.api("GET", `/api/feedback?limit=${enc}&offset=${enc}`)).status, 200);
      assert.equal((await t.api("GET", `/api/feedback-images/${enc}`)).status, 404);
      assert.equal((await t.api("GET", `/uploads/${enc}`)).status, 404);
    }
    // admin: ids maliciosos nas rotas
    const cookie = await adminCookie(t);
    for (const p of payloads) {
      const enc = encodeURIComponent(p);
      assert.equal((await t.api("DELETE", `/api/admin/products/${enc}`, undefined, cookie)).status, 404);
      assert.equal((await t.api("DELETE", `/api/admin/orders/${enc}`, undefined, cookie)).status, 404);
      assert.equal((await t.api("PATCH", `/api/admin/feedback/${enc}`, { hidden: true }, cookie)).status, 404);
    }
    // texto com SQL numa avaliação é guardado literalmente (não executado)
    const evil = "Ótima'); DROP TABLE feedback;-- <script>alert(1)</script>";
    const fb = await t.api("POST", "/api/feedback", { rating: 5, comment: evil, name: "Robert'); DROP TABLE orders;--", elapsedMs: 5000 });
    assert.equal(fb.status, 201);
    assert.equal(fb.json.review.comment, evil);
    assert.equal(fb.json.review.name, "Robert'); DROP TABLE orders;--");
    // nada foi apagado nem criado
    assert.deepEqual(tables(t), before);
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM products").get().n, products);
  } finally {
    t.close();
  }
});

test("segurança: XSS no nome do produto sai escapado na prévia do link; imagem com 'javascript:' é recusada", async () => {
  const t = await setup();
  try {
    const cookie = await adminCookie(t);
    const xss = `Chuteira "><script>alert(1)</script>`;
    const created = await t.api("POST", "/api/admin/products", { name: xss, category: "Campo", price: 10, sizes: [40], imageData: png() }, cookie);
    assert.equal(created.status, 201);
    const html = withProductPreview("<html><head><title>x</title></head></html>", created.json, "https://loja.example.com");
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.match(html, /&lt;script&gt;/);
    for (const image of ["javascript:alert(1)", "data:text/html,<b>x</b>", "/uploads/../../.env", "//evil.example.com/x.png", 'https://x.com/a.png" onerror="alert(1)', "http://inseguro.com/a.png"]) {
      const r = await t.api("POST", "/api/admin/products", { name: "X", category: "Campo", price: 10, sizes: [40], image }, cookie);
      assert.equal(r.status, 422, `imagem aceita indevidamente: ${image}`);
    }
    assert.equal((await t.api("POST", "/api/admin/products", { name: "Y", category: "Campo", price: 10, sizes: [40], image: "https://cdn.example.com/chuteira.jpg" }, cookie)).status, 201);
  } finally {
    t.close();
  }
});

test("segurança: cabeçalhos (CSP, anti-clickjacking, HSTS em https) e respostas sem detalhes internos", async () => {
  const t = await setup();
  try {
    const r = await t.api("GET", "/api/health");
    assert.deepEqual(r.json, { ok: true });
    const h = r.headers;
    assert.equal(h.get("x-powered-by"), null);
    assert.match(h.get("content-security-policy"), /script-src 'self'/);
    assert.match(h.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(h.get("content-security-policy"), /object-src 'none'/);
    assert.equal(h.get("x-frame-options"), "DENY");
    assert.equal(h.get("x-content-type-options"), "nosniff");
    assert.equal(h.get("cross-origin-opener-policy"), "same-origin-allow-popups");
    assert.equal(h.get("cache-control"), "no-store");
    assert.equal(h.get("strict-transport-security"), null); // http local: sem HSTS
  } finally {
    t.close();
  }
  const s = await setup({ PUBLIC_URL: "https://loja.example.com", ADMIN_PASSWORD: "uma-senha-bem-forte-123" });
  try {
    const r = await s.api("GET", "/api/health");
    assert.match(r.headers.get("strict-transport-security"), /max-age=31536000/);
    assert.match(r.headers.get("content-security-policy"), /upgrade-insecure-requests/);
    // cookie do admin com prefixo __Host- (Secure, sem Domain)
    const login = await s.api("POST", "/api/admin/login", { password: "uma-senha-bem-forte-123" });
    assert.match(login.headers.get("set-cookie"), /^__Host-tn_admin=.*; Path=\/; HttpOnly; SameSite=Strict; Secure/);
  } finally {
    s.close();
  }
});

test("segurança: admin — força bruta, senha fraca, CSRF, sessão revogada e corpo grande sem login", async () => {
  // senha fraca em site publicado: o painel não abre
  const weak = await setup({ PUBLIC_URL: "https://loja.example.com", ADMIN_PASSWORD: "ruan" });
  try {
    const r = await weak.api("POST", "/api/admin/login", { password: "ruan" });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, "weak_admin_password");
  } finally {
    weak.close();
  }

  const t = await setup();
  try {
    // CSRF: pedido vindo de outro site é recusado (Origin e Sec-Fetch-Site)
    assert.equal((await t.api("POST", "/api/admin/login", { password: "s3cret-pass" }, { origin: "https://evil.example.com" })).status, 403);
    assert.equal((await t.api("POST", "/api/admin/login", { password: "s3cret-pass" }, { "sec-fetch-site": "cross-site" })).status, 403);
    const cookie = await adminCookie(t);
    assert.equal((await t.api("DELETE", "/api/admin/orders/1", undefined, { ...cookie, "sec-fetch-site": "cross-site" })).status, 403);

    // sem login, um corpo de 5 MB é recusado sem ser lido (401, não 413)
    const big = JSON.stringify({ name: "x".repeat(5 * 1024 * 1024) });
    assert.equal((await t.api("POST", "/api/admin/products", big)).status, 401);
    // cookie malformado não derruba o servidor
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, { cookie: "tn_admin=%E0%A4%A" })).status, 401);
    // token adulterado
    const forged = cookie.cookie.replace(/\.[^.]+$/, ".AAAA");
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, { cookie: forged })).status, 401);

    // sair invalida o token (mesmo se alguém tiver copiado o cookie)
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, cookie)).status, 200);
    await t.api("POST", "/api/admin/logout", undefined, cookie);
    assert.equal((await t.api("GET", "/api/admin/orders", undefined, cookie)).status, 401);

    // força bruta: depois do limite, nem a senha certa passa (bloqueio antes da comparação)
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const r = await t.api("POST", "/api/admin/login", { password: `chute-${i}` });
      statuses.push(r.status);
      if (r.status === 429) break;
    }
    assert.ok(statuses.includes(401), "senhas erradas devem dar 401 antes do bloqueio");
    assert.equal(statuses.at(-1), 429, "depois de várias tentativas, o IP é bloqueado");
    const blocked = await t.api("POST", "/api/admin/login", { password: "s3cret-pass" });
    assert.equal(blocked.status, 429);
  } finally {
    t.close();
  }
});

test("segurança: sessão do admin cai quando a senha muda; limitador consulta sem contar", () => {
  const secret = "s".repeat(32);
  const tok = signSession(secret, 60_000, "senha-antiga-123");
  assert.ok(readSession(secret, tok, "senha-antiga-123"));
  assert.equal(readSession(secret, tok, "senha-nova-456789"), null);
  assert.equal(readSession("outro-segredo".repeat(3), tok, "senha-antiga-123"), null);
  assert.equal(readSession(secret, `${tok}.extra`, "senha-antiga-123"), null);
  assert.equal(readSession(secret, "x".repeat(600), "senha-antiga-123"), null);
  const rl = createRateLimiter({ windowMs: 60_000, max: 2 });
  assert.equal(rl.peek("ip"), 0);
  rl.consume("ip");
  rl.consume("ip");
  assert.ok(rl.peek("ip") > 0);
  assert.deepEqual(Object.keys(parseCookies("a=%E0%A4%A; b=ok")), ["b"]);
});

test("segurança: uploads só servem imagens geradas pelo servidor; envios gigantes são barrados", async () => {
  const t = await setup();
  try {
    // arquivos internos nunca são servidos (com o site compilado, estes endereços recebem a página inicial)
    for (const p of ["/uploads/..%2F..%2Fpackage.json", "/uploads/.env", "/uploads/x.html", "/uploads/" + "a".repeat(24) + ".svg"]) {
      assert.equal((await t.api("GET", p)).status, 404, p);
    }
    for (const p of ["/.env", "/server/config.js", "/package.json", "/data/tn-sports.db", "/%2e%2e/%2e%2e/etc/passwd"]) {
      const r = await fetch(t.base + p);
      const body = await r.text();
      assert.ok(r.status === 404 || /^<!doctype html>/i.test(body.trim()), `${p}: ${r.status}`);
      for (const secret of ["MP_ACCESS_TOKEN=", "ADMIN_PASSWORD=", "loadConfig", '"dependencies"', "SQLite format", "root:"])
        assert.ok(!body.includes(secret), `${p} vazou "${secret}"`);
    }
    const cookie = await adminCookie(t);
    const created = await t.api("POST", "/api/admin/products", { name: "Img", category: "Campo", price: 10, sizes: [40], imageData: png() }, cookie);
    const img = await fetch(t.base + created.json.image);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.match(img.headers.get("content-security-policy"), /sandbox/);
    // HTML disfarçado de imagem é recusado
    const fake = "data:image/png;base64," + Buffer.from("<html><script>alert(1)</script></html>").toString("base64");
    assert.equal((await t.api("POST", "/api/admin/products", { name: "F", category: "Campo", price: 10, sizes: [40], imageData: fake }, cookie)).status, 422);
    // lista gigante nas avaliações é barrada antes da validação (sem estourar memória)
    const started = Date.now();
    const huge = await t.api("POST", "/api/feedback", { rating: 5, comment: "ataque de memória", images: Array(200_000).fill(1), elapsedMs: 5000 });
    assert.equal(huge.status, 400);
    assert.ok(Date.now() - started < 15_000); // recusa rápida (folga para máquinas lentas)
    // corpo acima do limite nas rotas públicas
    assert.equal((await t.api("POST", "/api/orders", JSON.stringify({ items: [], idempotencyKey: "x".repeat(30 * 1024) }))).status, 413);
    // JSON quebrado
    assert.equal((await t.api("POST", "/api/orders", "{nao é json")).status, 400);
  } finally {
    t.close();
  }
});
