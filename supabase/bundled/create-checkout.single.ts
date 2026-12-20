// FILE AUTOGENERATO self-contained per il deploy da Dashboard Supabase.
// Sorgente reale: supabase/functions/* — modifica li e rigenera, non qui.

import Stripe from "https://esm.sh/stripe@17.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=deno";

/* ===== util.ts ===== */
// Utility condivise per le Edge Functions FM Design Shop

export const CATALOG_URL =
  "https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop/shop-data/index.json";

export const SITE_OVERRIDES_URL =
  "https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop/shop-data/site-overrides.json";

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

// Spedizione Italia — tariffe REALI dell'account FM (calibrate via API), importi LORDI (IVA IT) per il PESO TOTALE
// di una spedizione. 0-2kg 7,32€ | 2.01-10kg 10,98€ | 10.01-25kg 13,42€ | >25kg pallet Dachser 61€ base (approssimato).
// Zona di spedizione dal CAP/provincia: nord-centro, sud, isole.
function shipZone(postcode?: string, province?: string): "nord" | "sud" | "isole" {
  const prov = (province || "").toUpperCase().trim();
  const isole = new Set(["AG","CL","CT","EN","ME","PA","RG","SR","TP","CA","NU","OR","SS","SU","VS","CI","OG","OT"]);
  if (prov && isole.has(prov)) return "isole";
  const c = parseInt((postcode || "").trim().slice(0, 2), 10);
  if (!isNaN(c)) {
    if (c >= 7 && c <= 9) return "isole";    // Sardegna 07-09
    if (c >= 90 && c <= 98) return "isole";  // Sicilia 90-98
    if (c >= 64 && c <= 89) return "sud";    // Abruzzo/Molise/Campania/Puglia/Basilicata/Calabria
  }
  return "nord"; // Nord-Centro (00-63 e resto)
}

// Spedizione per ARTICOLO, a fasce di peso (kg) × zona. Tariffe calibrate sulle
// tariffe reali del corriere piu' economico. Il totale per fornitore e' la somma.
function shipItemEur(kg: number, zone: "nord" | "sud" | "isole"): number {
  const bands: Record<string, Array<[number, number]>> = {
    nord:  [[10, 12], [25, 20], [45, 40], [65, 90], [90, 180], [130, 230]],
    sud:   [[10, 14], [25, 25], [45, 45], [65, 150], [90, 310], [130, 390]],
    isole: [[10, 22], [25, 45], [45, 75], [65, 175], [90, 335], [130, 430]],
  };
  const extra: Record<string, number> = { nord: 2.5, sud: 4, isole: 4.5 };
  const T = bands[zone];
  for (const [maxKg, price] of T) if (kg <= maxKg) return price;
  const last = T[T.length - 1];
  return last[1] + Math.ceil(kg - 130) * extra[zone];
}

// ActiveShop (Polonia): spedizione per ARTICOLO a FASCE DI PESO, tariffa UNICA NAZIONALE
// (misurata reale: identica per nord/sud/isole). GLS fino a ~25kg, poi Dachser.
function shipActiveEur(kg: number): number {
  if (kg <= 2) return 8;
  if (kg <= 10) return 11;
  if (kg <= 25) return 14;
  if (kg <= 45) return 62;
  if (kg <= 75) return 125;
  if (kg <= 110) return 248;
  return 248 + Math.ceil(kg - 110) * 4;
}

export async function loadCatalog(): Promise<Map<string, CatalogItem>> {
  if (_cache && Date.now() - _cache.at < 5 * 60_000) return _cache.map;
  const res = await fetch(CATALOG_URL, { headers: { "cache-control": "no-cache" } });
  if (!res.ok) throw new Error(`Catalogo non raggiungibile: ${res.status}`);
  const arr = await res.json() as CatalogItem[];
  // Prezzi SITO: site-overrides.json (prezzo listino -10%, tranne <=20€). L'importo addebitato segue questo file.
  let siteOv: Record<string, number> = {};
  try {
    const r2 = await fetch(SITE_OVERRIDES_URL, { headers: { "cache-control": "no-cache" } });
    if (r2.ok) siteOv = await r2.json() as Record<string, number>;
  } catch (_) { /* fallback: prezzo da catalogo */ }
  for (const x of arr) { const o = siteOv[String(x.k)]; if (o != null) x.p = o; }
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
 *
 * Spedizione (per fornitore): calcolo LOCALE per articolo a fasce di peso × zona — funzione pura, sicura in concorrenza
 * e sempre uguale all'addebito Stripe. Il LIVE ActiveShop si usa solo per l'ordine reale (webhook).
 */

interface CartLine { sku: string; qty: number; }
interface Body {
  items: CartLine[];
  customer: { email: string; first?: string; last?: string; phone?: string };
  shipping?: { street?: string; city?: string; postcode?: string; province?: string; country?: string };
  wants_invoice?: boolean;
  fiscal?: { company?: string; vat?: string; tax_code?: string; sdi?: string; pec?: string };
  estimateOnly?: boolean; // true = calcola solo subtotale+spedizione+totale, NON crea ordine né sessione Stripe
  saveQuote?: boolean;    // true = salva come PREVENTIVO (status "quote"), niente Stripe; ritorna numero + link
  getQuote?: string;      // numero preventivo = recupera gli articoli salvati (per riprendere il carrello)
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Metodo non consentito" }, 405);

  try {
    const body = await req.json() as Body;

    // Modalità "recupera preventivo": ritorna gli articoli di un preventivo salvato (per riprendere il carrello).
    if (body.getQuote) {
      const supaQ = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
      const { data: q } = await supaQ.from("orders")
        .select("id, external_number, created_at")
        .eq("external_number", String(body.getQuote)).eq("status", "quote").maybeSingle();
      if (!q) return json({ error: "Preventivo non trovato" }, 404);
      const { data: its } = await supaQ.from("order_items").select("sku, qty").eq("order_id", q.id);
      return json({
        ok: true, quote_number: q.external_number, saved_at: q.created_at,
        items: (its ?? []).map((i) => ({ sku: i.sku, qty: i.qty })),
      });
    }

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

    // ---- Spedizione: per ARTICOLO, a fasce di peso × zona (dal CAP). ----
    // Calcolo LOCALE e puro (sicuro in concorrenza): l'importo mostrato coincide con quello addebitato.
    // Tariffe calibrate sulle tariffe reali del corriere piu' economico (Weelko; ActiveShop usa le stesse
    // come interim prudente, in attesa della calibrazione dedicata). SHIPPING_FLAT_EUR (>0) forza un forfait.
    const flatOverride = Number(Deno.env.get("SHIPPING_FLAT_EUR") ?? "0");
    let shipping = 0;
    if (flatOverride > 0) {
      shipping = flatOverride;
    } else {
      const zone = shipZone(body.shipping?.postcode, body.shipping?.province);
      for (const l of body.items) {
        const p = catalog.get(String(l.sku))!; // già validato sopra
        const qty = Math.min(l.qty, p.s);
        const w = Number(p.w);
        const kg = isNaN(w) || w <= 0 ? 10 : w;
        const sup = p.sup && p.sup !== "" ? p.sup : "activeshop";
        const unit = sup === "weelko" ? shipItemEur(kg, zone) : shipActiveEur(kg);
        shipping += unit * qty;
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
    // Preventivo = numero PREV-...; ordine = FMD-...
    const externalNumber = body.saveQuote
      ? `PREV-${new Date().getFullYear()}-${Date.now().toString(36).toUpperCase().slice(-6)}`
      : makeExternalNumber();

    // Crea l'ordine (o il preventivo)
    const { data: order, error: oerr } = await supa.from("orders").insert({
      external_number: externalNumber,
      status: body.saveQuote ? "quote" : "pending_payment",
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

    // ===== Modalità "salva preventivo": niente Stripe. Email col link e ritorno del numero. =====
    if (body.saveQuote) {
      const resumeUrl = `${shopUrl}/?quote=${externalNumber}`;
      const resendKey = Deno.env.get("RESEND_API_KEY");
      const adminEmail = Deno.env.get("ADMIN_EMAIL");
      const shopFrom = Deno.env.get("SHOP_FROM");
      const eur = (n: number) => Number(n).toFixed(2).replace(".", ",") + " €";
      const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const txt = orderItems.map((i: any) => `  ${i.qty}x ${i.name} — ${eur(i.line_total_eur)}`).join("\n");
      const emailed = !!(resendKey && shopFrom && body.customer.email);
      if (resendKey) {
        if (shopFrom && body.customer.email) {
          const hi = body.customer.first ? " " + esc(body.customer.first) : "";
          const itemRows = orderItems.map((i: any) =>
            `<tr><td style="padding:8px 0;border-bottom:1px solid #e6e3de;font:400 14px Arial,Helvetica,sans-serif;color:#111;"><strong>${esc(i.qty)}&#215;</strong> ${esc(i.name)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid #e6e3de;font:700 14px Arial,Helvetica,sans-serif;color:#111;white-space:nowrap;">${eur(i.line_total_eur)}</td></tr>`).join("");
          const html = `<div style="margin:0;padding:24px 0;background:#b0b0b0;font-family:Arial,Helvetica,sans-serif;"><table width="600" cellpadding="0" cellspacing="0" role="presentation" align="center" style="border-collapse:collapse;width:600px;max-width:100%;margin:0 auto;background:#f5f5f5;"><tr><td style="background:#111;padding:22px 24px;" align="center"><span style="font:800 22px Arial,Helvetica,sans-serif;letter-spacing:7px;color:#f5f5f5;">FM&#160;DESIGN</span><span style="font:700 10px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#111;background:#c8a96e;padding:3px 7px;margin-left:6px;">SHOP</span></td></tr><tr><td style="padding:26px 24px 8px;"><div style="font:800 20px Arial,Helvetica,sans-serif;color:#111;">Il tuo preventivo${hi}</div><div style="font:700 13px Arial,Helvetica,sans-serif;color:#c8a96e;letter-spacing:1px;margin-top:4px;">${esc(externalNumber)}</div><p style="font:400 14px Arial,Helvetica,sans-serif;color:#444;line-height:1.6;margin:14px 0 0;">Ecco il riepilogo. Quando vuoi completare l'ordine, usa il pulsante qui sotto: ritrovi tutto pronto nel carrello.</p></td></tr><tr><td style="padding:10px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${itemRows}</table><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:10px;"><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:3px 0;">Subtotale</td><td align="right" style="font:400 13px Arial,Helvetica,sans-serif;color:#111;">${eur(subtotal)}</td></tr><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:3px 0;">Spedizione</td><td align="right" style="font:400 13px Arial,Helvetica,sans-serif;color:#111;">${shipping > 0 ? eur(shipping) : "Gratuita"}</td></tr><tr><td style="padding:8px 0 0;border-top:2px solid #111;font:800 15px Arial,Helvetica,sans-serif;color:#111;">Totale &middot; IVA incl.</td><td align="right" style="padding:8px 0 0;border-top:2px solid #111;font:800 18px Arial,Helvetica,sans-serif;color:#111;">${eur(total)}</td></tr></table></td></tr><tr><td style="padding:20px 24px;" align="center"><a href="${resumeUrl}" style="display:inline-block;background:#111;color:#c8a96e;text-decoration:none;font:700 13px Arial,Helvetica,sans-serif;letter-spacing:2px;text-transform:uppercase;padding:14px 28px;">Completa l'ordine</a><div style="font:400 11px Arial,Helvetica,sans-serif;color:#999;margin-top:10px;word-break:break-all;">oppure copia questo link:<br>${esc(resumeUrl)}</div></td></tr><tr><td style="background:#111;padding:14px 24px;" align="center"><span style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#c8a96e;text-transform:uppercase;">FM Design</span></td></tr></table></div>`;
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: shopFrom, to: [body.customer.email],
              subject: `Il tuo preventivo ${externalNumber} — FM Design`, html,
              text: `Il tuo preventivo ${externalNumber}\n\n${txt}\n\nSubtotale: ${eur(subtotal)}\nSpedizione: ${shipping > 0 ? eur(shipping) : "Gratuita"}\nTotale: ${eur(total)} (IVA inclusa)\n\nCompleta l'ordine: ${resumeUrl}\n\nFM Design`,
            }),
          }).catch((e) => console.error("Email preventivo cliente fallita:", e));
        }
        if (adminEmail) {
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: (Deno.env.get("SHOP_FROM") || "FM Design Shop <onboarding@resend.dev>"), to: [adminEmail],
              subject: `Nuovo preventivo salvato ${externalNumber} — ${total} EUR`,
              text: `Un cliente ha salvato un preventivo (possibile lead).\n\nNumero: ${externalNumber}\nCliente: ${body.customer.email}\nTotale: ${eur(total)}\n\nPRODOTTI:\n${txt}\n\nLink: ${resumeUrl}`,
            }),
          }).catch((e) => console.error("Email preventivo admin fallita:", e));
        }
      }
      return json({
        ok: true, quote_number: externalNumber, resume_url: resumeUrl, emailed,
        subtotal_eur: subtotal, shipping_eur: shipping, total_eur: total,
      });
    }

    // ===== Commissione piattaforma — Stripe Connect (direct charges) =====
    // Si ATTIVA da sola solo quando FM è onboardato e STRIPE_CONNECTED_ACCOUNT è impostato.
    // Finché non c'è, il checkout resta IDENTICO a oggi (account singolo) → negozio sempre operativo.
    //   STRIPE_SECRET_KEY        → con Connect attivo dev'essere la chiave della PIATTAFORMA
    //   STRIPE_CONNECTED_ACCOUNT → acct_... di FM (merchant: incassa, fattura, paga le fee Stripe)
    //   PLATFORM_FEE_BPS         → commissione in punti base (default 300 = 3,00%)
    //   FEE_BASE                 → "total" (default) | "goods" (merce, IVA incl.) | "net" (merce senza IVA)
    const connectedAccount = (Deno.env.get("STRIPE_CONNECTED_ACCOUNT") || "").trim();
    const feeBps = Number(Deno.env.get("PLATFORM_FEE_BPS") ?? "300");
    const feeBase = (Deno.env.get("FEE_BASE") || "total").toLowerCase();
    let applicationFeeCents = 0;
    if (connectedAccount && feeBps > 0) {
      const base = feeBase === "goods" ? subtotal
        : feeBase === "net" ? +(subtotal / 1.22).toFixed(2)
        : total;
      applicationFeeCents = Math.round((base * 100 * feeBps) / 10000);
    }

    // Sessione Stripe Checkout
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      line_items: lineItems,
      customer_email: body.customer.email,
      success_url: `${shopUrl}/?order=success&ref=${externalNumber}`,
      cancel_url: `${shopUrl}/?order=cancelled`,
      metadata: {
        order_id: order.id,
        external_number: externalNumber,
        ...(applicationFeeCents > 0 ? { platform_fee_eur: (applicationFeeCents / 100).toFixed(2) } : {}),
      },
      locale: "it",
    };
    if (connectedAccount && applicationFeeCents > 0) {
      sessionParams.payment_intent_data = {
        application_fee_amount: applicationFeeCents,
        description: `Ordine ${externalNumber}`,
        metadata: {
          external_number: externalNumber,
          commissione: "Commissione servizio FM Design",
          fee_bps: String(feeBps),
          fee_base: feeBase,
        },
      };
    }
    const session = connectedAccount
      ? await stripe.checkout.sessions.create(sessionParams, { stripeAccount: connectedAccount })
      : await stripe.checkout.sessions.create(sessionParams);

    await supa.from("orders").update({ stripe_session_id: session.id }).eq("id", order.id);

    return json({ url: session.url, order: externalNumber });
  } catch (e) {
    console.error("create-checkout error:", e);
    return json({ error: "Errore nella creazione del pagamento" }, 500);
  }
});