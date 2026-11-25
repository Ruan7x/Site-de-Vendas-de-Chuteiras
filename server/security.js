import crypto from "node:crypto";

/** Limitador em memória (janela deslizante). Suficiente para uma instância única. */
export function createRateLimiter({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  /** Registra uma tentativa. Retorna 0 se permitido, ou os segundos até poder tentar de novo. */
  function consume(k) {
    const now = Date.now();
    const recent = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
    recent.push(now);
    hits.set(k, recent);
    if (hits.size > 5000) {
      for (const [kk, arr] of hits) if (!arr.some((t) => now - t < windowMs)) hits.delete(kk);
      // teto de memória: muitos IPs diferentes (ex.: ataque distribuído) não fazem o mapa crescer sem limite
      if (hits.size > 20000) for (const kk of [...hits.keys()].slice(0, hits.size - 20000)) hits.delete(kk);
    }
    return 0;
  }
  function rateLimit(req, res, next) {
    const wait = consume(key(req));
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({
        error: "rate_limited",
        message: "Muitas tentativas em pouco tempo. Aguarde um instante e tente novamente.",
      });
    }
    next();
  }
  /** Quanto falta para liberar (em segundos) SEM registrar tentativa; 0 = liberado. */
  function peek(k) {
    const now = Date.now();
    const recent = (hits.get(k) || []).filter((t) => now - t < windowMs);
    return recent.length >= max ? Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000)) : 0;
  }
  rateLimit.consume = consume;
  rateLimit.peek = peek;
  return rateLimit;
}

export const sha256Hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Sessão do admin: token assinado (HMAC) com validade, id único (jti) e uma "impressão" da senha atual.
 * Trocar ADMIN_PASSWORD (ou SESSION_SECRET) invalida todas as sessões abertas; sair invalida o token.
 */
const passwordTag = (secret, password) =>
  crypto.createHmac("sha256", secret).update(`pw:${password}`).digest("base64url").slice(0, 16);

export function signSession(secret, ttlMs, password = "") {
  const body = { exp: Date.now() + ttlMs, jti: crypto.randomBytes(12).toString("base64url"), pv: passwordTag(secret, password) };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/** Devolve os dados da sessão válida ({ jti, exp }) ou null. */
export function readSession(secret, token, password = "", revoked = null) {
  if (typeof token !== "string" || token.length > 512) return null;
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof s.exp !== "number" || s.exp <= Date.now()) return null;
    if (typeof s.pv !== "string" || !safeEqual(s.pv, passwordTag(secret, password))) return null;
    if (revoked?.has(s.jti)) return null;
    return { jti: String(s.jti), exp: s.exp };
  } catch {
    return null;
  }
}

export const verifySession = (secret, token, password = "", revoked = null) =>
  readSession(secret, token, password, revoked) !== null;

/** Lista de tokens encerrados ("Sair"), guardada até eles expirarem. */
export function createRevocationList() {
  const items = new Map();
  return {
    add(jti, exp) {
      if (!jti) return;
      items.set(jti, exp);
      if (items.size > 1000) for (const [k, e] of items) if (e <= Date.now()) items.delete(k);
    },
    has: (jti) => items.has(jti),
  };
}

export function parseCookies(header = "") {
  const out = Object.create(null);
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* cookie malformado (ex.: "%E0"): ignora em vez de derrubar a requisição */
    }
  }
  return out;
}

export const newPublicId = () => crypto.randomBytes(18).toString("base64url"); // 24 chars, 144 bits
export const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{24}$/;
