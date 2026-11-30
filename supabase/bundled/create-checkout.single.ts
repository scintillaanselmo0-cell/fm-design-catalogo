// FILE AUTOGENERATO self-contained per il deploy da Dashboard Supabase.
// Sorgente reale: supabase/functions/* — modifica li e rigenera, non qui.

import Stripe from "https://esm.sh/stripe@17.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=deno";

/* ===== util.ts ===== */
// Utility condivise per le Edge Functions FM Design Shop

export const CATALOG_URL =
  "https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop/shop-data/index.json";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

export function env(k: string): string {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`Secret mancante: ${k}`);
  return v;
}

// Catalogo autoritativo: SKU -> { nome, prezzo (IVA incl.), stock, ... }
// Carica l'index pubblico del sito (fonte unica dei prezzi; MAI fidarsi del client).
export interface CatalogItem { k: string; n: string; p: number; s: number; i: string; b: string; sup?: string; w?: number; }
let _cache: { at: number; map: Map<string, CatalogItem> } | null = null;

// Spedizione Italia (tariffe ActiveShop GLS/pallet): importo LORDO (netto × 1.22, IVA IT) per il PESO TOTALE
// di una spedizione. 0-2kg 11€ | 2.01-10kg 16,50€ | 10.01-25kg 18€ | >25kg pallet 110€ base (approssimato).
function shipItalyByWeight(kg: number): number {
  if (kg <= 2) return 13.42;
  if (kg <= 10) return 20.13;
  if (kg <= 25) return 21.96;
  return 134.20;
}

export async function loadCatalog(): Promise<Map<string, CatalogItem>> {
  if (_cache && Date.now() - _cache.at < 5 * 60_000) return _cache.map;
  const res = await fetch(CATALOG_URL, { headers: { "cache-control": "no-cache" } });
  if (!res.ok) throw new Error(`Catalogo non raggiungibile: ${res.status}`);
  const arr = await res.json() as CatalogItem[];
  const map = new Map(arr.map((x) => [String(x.k), x]));
  _cache = { at: Date.now(), map };
  return map;
}

// Numero ordine leggibile: FMD-AAAA-<timestamp base36>
export function makeExternalNumber(): string {
  const y = new Date().getFullYear();
  const t = Date.now().toString(36).toUpperCase().slice(-6);
  return `FMD-${y}-${t}`;
}

/* ===== ActiveShop: stima spedizione LIVE (EUR, IVA incl.) — NON crea ordini ===== */
const AS_HOST = "https://b2b.activeshop.com.pl", AS_STORE = "B2B_PL_pl", AS_BASE = `${AS_HOST}/rest/${AS_STORE}/V1`;
let _asTok: { token: string; exp: number } | null = null;
async function asReq(path: string, body: unknown, token?: string, method = "POST"): Promise<any> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (token) h["Authorization"] = `Bearer ${token}`;
  const r = await fetch(`${AS_BASE}${path}`, { method, headers: h, body: body != null ? JSON.stringify(body) : undefined });
  const txt = await r.text();
  if (!r.ok) throw new Error(`ActiveShop ${r.status} @ ${path}: ${txt.slice(0, 200)}`);
  return txt ? JSON.parse(txt) : null;
}
// Svuota il carrello attivo (Magento /carts/mine è unico e persistente → va pulito prima di riusarlo).
async function asClear(t: string): Promise<void> {
  try {
    const items = await asReq("/carts/mine/items", null, t, "GET");
    for (const it of items || []) if (it?.item_id != null) await asReq(`/carts/mine/items/${it.item_id}`, null, t, "DELETE");
  } catch (_e) { /* vuoto o inesistente: ok */ }
}
async function asToken(): Promise<string> {
  const now = Date.now();
  if (_asTok && _asTok.exp > now + 60_000) return _asTok.token;
  const token = await asReq("/integration/customer/token", { username: env("ACTIVESHOP_USER"), password: env("ACTIVESHOP_PASS") });
  _asTok = { token, exp: now + 50 * 60_000 };
  return token;
}
// Ritorna il metodo più economico (EUR IVA incl.) o null → fallback tabella per peso.
async function estimateActiveShopShippingEUR(lines: { sku: string; qty: number }[], address: any): Promise<number | null> {
  try {
    if (!lines.length) return 0;
    const t = await asToken();
    const quoteId = await asReq("/carts/mine", null, t);
    await asClear(t); // parti SEMPRE da un carrello pulito (evita accumulo tra stime)
    for (const l of lines) await asReq("/carts/mine/items", { cartItem: { sku: l.sku, qty: l.qty, quote_id: quoteId } }, t);
    await asReq("/activ-checkout/set-currency", { currencyCode: "EUR" }, t);
    const methods = (await asReq("/carts/mine/estimate-shipping-methods", { address }, t) || []).filter((m: any) => m.available);
    if (!methods.length) return null;
    const cheapest = methods.sort((a: any, b: any) => a.price_incl_tax - b.price_incl_tax)[0];
    return +Number(cheapest.price_incl_tax).toFixed(2);
  } catch (_e) {
    return null;
  }
}


/* ===== create-checkout ===== */
/**
 * create-checkout — crea la sessione di pagamento Stripe e l'ordine (pending).
 *
 * Il prezzo NON si fida mai del client: viene ricalcolato dal catalogo
 * pubblico del sito (fonte unica). Verifica anche la disponibilità.
 *
 * Secret necessari (impostati in Supabase, mai nel codice):
 *   STRIPE_SECRET_KEY         (chiave test: sk_test_...)
 *   SUPABASE_URL              (automatico in Edge)
 *   SUPABASE_SERVICE_ROLE_KEY (automatico in Edge)
 *   SHOP_URL                  (es. https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop)
 *   SHIPPING_FLAT_EUR         (opzionale — se >0 forza un forfait unico su tutto l'ordine, bypassa il calcolo per peso)
 *   SHIP_WEELKO_EUR           (opzionale, default 20 — forfait spedizione per i prodotti senza peso, es. Weelko)
 *   ACTIVESHOP_USER / ACTIVESHOP_PASS  (per la stima spedizione LIVE; senza, si usa la tabella per peso)
 *
 * Spedizione (per fornitore): ActiveShop = stima LIVE dall'API (fallback tabella per peso); Weelko = SHIP_WEELKO_EUR.
 */

interface CartLine { sku: string; qty: number; }
interface Body {
  items: CartLine[];
  customer: { email: string; first?: string; last?: string; phone?: string };
  shipping?: { street?: string; city?: string; postcode?: string; province?: string; country?: string };
  wants_invoice?: boolean;
  fiscal?: { company?: string; vat?: string; tax_code?: string; sdi?: string; pec?: string };
  estimateOnly?: boolean; // true = calcola solo subtotale+spedizione+totale, NON crea ordine né sessione Stripe
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Metodo non consentito" }, 405);

  try {
    const body = await req.json() as Body;
    if (!body.items?.length) return json({ error: "Carrello vuoto" }, 400);
    if (!body.customer?.email) return json({ error: "Email mancante" }, 400);

    const catalog = await loadCatalog();
    const stripe = new Stripe(env("STRIPE_SECRET_KEY"), { apiVersion: "2024-12-18.acacia" });
    const supa = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
    const shopUrl = env("SHOP_URL");

    // Ricalcolo prezzi lato server + verifica stock
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [];
    const orderItems: Record<string, unknown>[] = [];
    let subtotal = 0;
    for (const l of body.items) {
      const p = catalog.get(String(l.sku));
      if (!p) return json({ error: `Prodotto non trovato: ${l.sku}` }, 400);
      if (!(l.qty > 0)) return json({ error: `Quantità non valida: ${l.sku}` }, 400);
      if (p.s <= 0) return json({ error: `Esaurito: ${p.n}` }, 409);
      const qty = Math.min(l.qty, p.s);
      const lineTotal = +(p.p * qty).toFixed(2);
      subtotal += lineTotal;
      lineItems.push({
        quantity: qty,
        price_data: {
          currency: "eur",
          unit_amount: Math.round(p.p * 100), // IVA inclusa
          product_data: { name: p.n, metadata: { sku: p.k } },
        },
      });
      orderItems.push({
        sku: p.k, name: p.n, qty, unit_price_eur: p.p, line_total_eur: lineTotal, image: p.i,
      });
    }

    // ---- Spedizione: LIVE da ActiveShop (esatta), con fallback alla tabella per peso. Per fornitore (= per spedizione). ----
    // SHIPPING_FLAT_EUR (>0) forza un forfait unico su tutto l'ordine (override/kill-switch).
    // SHIP_WEELKO_EUR = forfait per i prodotti senza peso (Weelko) finché non arrivano le tariffe reali.
    const flatOverride = Number(Deno.env.get("SHIPPING_FLAT_EUR") ?? "0");
    const weelkoShip = Number(Deno.env.get("SHIP_WEELKO_EUR") ?? "20");
    let shipping = 0;
    if (flatOverride > 0) {
      shipping = flatOverride;
    } else {
      const grp = new Map<string, { kg: number; hasW: boolean; lines: { sku: string; qty: number }[] }>();
      for (const l of body.items) {
        const p = catalog.get(String(l.sku))!; // già validato sopra
        const sup = p.sup && p.sup !== "" ? p.sup : "activeshop";
        const qty = Math.min(l.qty, p.s);
        const g = grp.get(sup) ?? { kg: 0, hasW: false, lines: [] };
        const w = Number(p.w);
        if (!isNaN(w) && w > 0) { g.kg += w * qty; g.hasW = true; }
        g.lines.push({ sku: p.k, qty });
        grp.set(sup, g);
      }
      const addr = {
        firstname: body.customer.first || "Cliente",
        lastname: body.customer.last || "-",
        street: [body.shipping?.street || "-"],
        city: body.shipping?.city || "-",
        postcode: body.shipping?.postcode || "",
        country_id: body.shipping?.country || "IT",
        region: body.shipping?.province || undefined,
        telephone: body.customer.phone || "0000000000",
      };
      const canQuote = !!(body.shipping?.postcode && body.shipping?.city);
      for (const [sup, g] of grp) {
        if (sup === "activeshop") {
          const live = canQuote ? await estimateActiveShopShippingEUR(g.lines, addr) : null;
          shipping += live != null ? live : shipItalyByWeight(g.kg); // LIVE esatta, altrimenti tabella
        } else if (!g.hasW) {
          shipping += weelkoShip;                                     // Weelko (senza peso) → forfait provvisorio
        } else {
          shipping += shipItalyByWeight(g.kg);
        }
      }
      shipping = +shipping.toFixed(2);
    }

    if (shipping > 0) {
      lineItems.push({
        quantity: 1,
        price_data: { currency: "eur", unit_amount: Math.round(shipping * 100),
          product_data: { name: "Spedizione" } },
      });
    }

    const total = +(subtotal + shipping).toFixed(2);

    // Modalità "solo stima": ritorna i totali (per il riepilogo nel carrello) senza creare ordine/Stripe.
    if (body.estimateOnly) {
      return json({ ok: true, subtotal_eur: subtotal, shipping_eur: shipping, total_eur: total });
    }

    const taxEur = +(total - total / 1.22).toFixed(2); // quota IVA 22% evidenziata
    const externalNumber = makeExternalNumber();

    // Crea ordine pending
    const { data: order, error: oerr } = await supa.from("orders").insert({
      external_number: externalNumber,
      status: "pending_payment",
      customer_email: body.customer.email,
      customer_first: body.customer.first ?? null,
      customer_last: body.customer.last ?? null,
      customer_phone: body.customer.phone ?? null,
      wants_invoice: !!body.wants_invoice,
      company_name: body.fiscal?.company ?? null,
      vat_number: body.fiscal?.vat ?? null,
      tax_code: body.fiscal?.tax_code ?? null,
      sdi_code: body.fiscal?.sdi ?? null,
      pec: body.fiscal?.pec ?? null,
      ship_street: body.shipping?.street ?? null,
      ship_city: body.shipping?.city ?? null,
      ship_postcode: body.shipping?.postcode ?? null,
      ship_province: body.shipping?.province ?? null,
      ship_country: body.shipping?.country ?? "IT",
      subtotal_eur: subtotal, shipping_eur: shipping, tax_eur: taxEur, total_eur: total,
    }).select("id").single();
    if (oerr) throw oerr;

    const rows = orderItems.map((r) => ({ ...r, order_id: order.id }));
    const { error: ierr } = await supa.from("order_items").insert(rows);
    if (ierr) throw ierr;

    // Sessione Stripe Checkout
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      customer_email: body.customer.email,
      success_url: `${shopUrl}/?order=success&ref=${externalNumber}`,
      cancel_url: `${shopUrl}/?order=cancelled`,
      metadata: { order_id: order.id, external_number: externalNumber },
      locale: "it",
    });

    await supa.from("orders").update({ stripe_session_id: session.id }).eq("id", order.id);

    return json({ url: session.url, order: externalNumber });
  } catch (e) {
    console.error("create-checkout error:", e);
    return json({ error: "Errore nella creazione del pagamento" }, 500);
  }
});