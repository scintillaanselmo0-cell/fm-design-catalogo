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
// sup = fornitore ("activeshop" | "weelko" | ...); se assente si assume "activeshop".
export interface CatalogItem { k: string; n: string; p: number; s: number; i: string; b: string; sup?: string; }
let _cache: { at: number; map: Map<string, CatalogItem> } | null = null;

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


/* ===== easyfatt.ts ===== */
/**
 * Generatore XML in formato Danea EasyFatt (tracciato "EasyfattDocuments").
 * Produce il documento di un ordine da importare in EasyFatt.
 *
 * NOTA: il tracciato EasyFatt ha molti campi opzionali; questo copre i
 * principali per corrispettivo/fattura di vendita online. Da validare con
 * UN import di prova nella tua versione di EasyFatt e rifinire se serve.
 */

export interface EasyfattRow {
  code?: string;      // SKU
  description: string;
  qty: number;
  price: number;      // prezzo unitario IVA INCLUSA (lordo)
  vatPercent: number; // es. 22
}

export interface EasyfattDoc {
  // "I" = Fattura, "C" = Corrispettivo (vendita senza fattura)
  documentType: "I" | "C";
  number?: string;        // lascia vuoto per numerazione automatica di EasyFatt
  date: string;           // YYYY-MM-DD
  customerName: string;
  customerAddress?: string;
  customerPostcode?: string;
  customerCity?: string;
  customerProvince?: string;
  customerCountry?: string;  // "IT"
  customerVat?: string;      // P.IVA
  customerTaxCode?: string;  // Codice Fiscale
  customerEmail?: string;
  customerSdi?: string;      // Codice destinatario SdI
  customerPec?: string;
  rows: EasyfattRow[];
  shippingCost?: number;     // IVA inclusa
  shippingVatPercent?: number;
  paymentName?: string;      // es. "Stripe"
  externalNumber?: string;   // nostro riferimento ordine
}

const esc = (s: string | undefined) =>
  (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const num = (n: number) => n.toFixed(2);

// Prezzo netto (imponibile) da lordo IVA inclusa
const netOf = (gross: number, vat: number) => gross / (1 + vat / 100);

export function buildEasyfattXml(doc: EasyfattDoc): string {
  const rowsXml = doc.rows.map((r) => {
    const netUnit = netOf(r.price, r.vatPercent);
    return `   <Row>
    <Code>${esc(r.code)}</Code>
    <Description>${esc(r.description)}</Description>
    <Qty>${r.qty}</Qty>
    <Um>pz</Um>
    <Price>${num(netUnit)}</Price>
    <Discounts></Discounts>
    <VatCode Perc="${r.vatPercent}" Class="Imponibile">${r.vatPercent}</VatCode>
    <Total>${num(netUnit * r.qty)}</Total>
   </Row>`;
  }).join("\n");

  const shipXml = (doc.shippingCost && doc.shippingCost > 0)
    ? `   <Row>
    <Description>Spese di spedizione</Description>
    <Qty>1</Qty>
    <Price>${num(netOf(doc.shippingCost, doc.shippingVatPercent ?? 22))}</Price>
    <VatCode Perc="${doc.shippingVatPercent ?? 22}" Class="Imponibile">${doc.shippingVatPercent ?? 22}</VatCode>
   </Row>`
    : "";

  // Totale documento lordo
  const grossTotal = doc.rows.reduce((s, r) => s + r.price * r.qty, 0) + (doc.shippingCost ?? 0);

  return `<?xml version="1.0" encoding="UTF-8"?>
<EasyfattDocuments AppVersion="2" Creator="FM Design Shop">
 <Documents>
  <Document>
   <DocumentType>${doc.documentType}</DocumentType>
   ${doc.number ? `<Number>${esc(doc.number)}</Number>` : ""}
   <Date>${doc.date}</Date>
   <CustomerName>${esc(doc.customerName)}</CustomerName>
   <CustomerAddress>${esc(doc.customerAddress)}</CustomerAddress>
   <CustomerPostcode>${esc(doc.customerPostcode)}</CustomerPostcode>
   <CustomerCity>${esc(doc.customerCity)}</CustomerCity>
   <CustomerProvince>${esc(doc.customerProvince)}</CustomerProvince>
   <CustomerCountry>${esc(doc.customerCountry ?? "IT")}</CustomerCountry>
   <CustomerVatCode>${esc(doc.customerVat)}</CustomerVatCode>
   <CustomerTel></CustomerTel>
   <CustomerEmail>${esc(doc.customerEmail)}</CustomerEmail>
   <CustomerFiscalCode>${esc(doc.customerTaxCode)}</CustomerFiscalCode>
   <CustomerEInvoiceDestCode>${esc(doc.customerSdi)}</CustomerEInvoiceDestCode>
   <CustomerPecEmail>${esc(doc.customerPec)}</CustomerPecEmail>
   <PaymentName>${esc(doc.paymentName ?? "Stripe")}</PaymentName>
   <InternalComment>Ordine web ${esc(doc.externalNumber)}</InternalComment>
   <Total>${num(grossTotal)}</Total>
   <Rows>
${rowsXml}${shipXml ? "\n" + shipXml : ""}
   </Rows>
  </Document>
 </Documents>
</EasyfattDocuments>`;
}


/* ===== activeshop.ts ===== */
/**
 * ActiveShop B2B — Checkout API client (dropshipping)
 * Magento 2 REST + estensioni "activ-checkout".
 *
 * Runtime-agnostico: usa fetch globale (Supabase Edge/Deno, Node 18+, Cloudflare).
 * Credenziali SOLO da variabili d'ambiente — mai hardcoded.
 *
 *   ACTIVESHOP_USER      = username account B2B FM Design
 *   ACTIVESHOP_PASS      = password account B2B FM Design
 *
 * Flusso (doc ufficiale, step 1→12):
 *   token → crea carrello → add item → set-currency EUR → stima spedizione
 *   → set spedizione → synchronizeQuoteParams(order_type:"dropshipping")
 *   → set-payment → place order (external_number + notification_email)
 * Post-ordine: orderTracking, orderDocuments.
 */

const HOST = "https://b2b.activeshop.com.pl";
const STORE = "B2B_PL_pl";
const BASE = `${HOST}/rest/${STORE}/V1`;

export interface Address {
  firstname: string;
  lastname: string;
  company?: string;
  street: string[];       // es. ["Via Roma", "12"]
  city: string;
  postcode: string;
  country_id: string;     // es. "IT"
  region_id?: number;     // opzionale (per IT spesso non serve)
  region?: string;        // provincia, se region_id assente
  telephone: string;
  email?: string;
}

export interface OrderLine { sku: string; qty: number; }

export interface PlaceOrderInput {
  lines: OrderLine[];
  shipping: Address;
  externalNumber: string;        // il NOSTRO numero d'ordine (es. "FMD-1042")
  notificationEmail: string;     // dove ActiveShop manda gli aggiornamenti
  comment?: string;
  currency?: "EUR" | "PLN";      // default EUR
  // Metodo con cui PAGHI ActiveShop. Da confermare con loro quale usare.
  supplierPaymentMethod?: string; // es. "banktransfer" | "payu_gateway" ...
}

// ─────────────────────────────────────────────────────────────
// Core HTTP
// ─────────────────────────────────────────────────────────────
let tokenCache: { token: string; exp: number } | null = null;

async function req<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string> || {}),
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new ActiveShopError(res.status, path, text);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export class ActiveShopError extends Error {
  constructor(public status: number, public path: string, public body: string) {
    super(`ActiveShop ${status} @ ${path}: ${body.slice(0, 300)}`);
    this.name = "ActiveShopError";
  }
}

// ─────────────────────────────────────────────────────────────
// 1. Token (login customer → bearer). Cache ~50 min.
// ─────────────────────────────────────────────────────────────
export async function getToken(force = false): Promise<string> {
  const now = Date.now();
  if (!force && tokenCache && tokenCache.exp > now + 60_000) return tokenCache.token;

  const username = env("ACTIVESHOP_USER");
  const password = env("ACTIVESHOP_PASS");
  const token = await req<string>("/integration/customer/token", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  tokenCache = { token, exp: now + 50 * 60_000 }; // conservativo; i token Magento durano ~1-4h
  return token;
}

// ─────────────────────────────────────────────────────────────
// Passi del checkout
// ─────────────────────────────────────────────────────────────
// 2. Crea carrello → quoteId
export const createCart = (t: string) =>
  req<number>("/carts/mine", { method: "POST" }, t);

// 3. Aggiungi articolo
export const addItem = (t: string, quoteId: number, sku: string, qty: number) =>
  req("/carts/mine/items", {
    method: "POST",
    body: JSON.stringify({ cartItem: { sku, qty, quote_id: quoteId } }),
  }, t);

// Svuota il carrello attivo (Magento /carts/mine è unico e persistente → va pulito prima di riusarlo).
export async function clearCart(t: string): Promise<void> {
  try {
    const items = await req<Array<{ item_id?: number }>>("/carts/mine/items", { method: "GET" }, t);
    for (const it of items || []) {
      if (it?.item_id != null) await req(`/carts/mine/items/${it.item_id}`, { method: "DELETE" }, t);
    }
  } catch (_e) { /* vuoto o inesistente: ok */ }
}

// 4. Valuta
export const availableCurrencies = (t: string, quoteId: number) =>
  req<string[]>("/activ-checkout/available-currencies", {
    method: "POST",
    body: JSON.stringify({ quoteId, addressInformation: {} }),
  }, t);

export const setCurrency = (t: string, currencyCode: string) =>
  req("/activ-checkout/set-currency", {
    method: "POST", body: JSON.stringify({ currencyCode }),
  }, t);

// 5. Stima metodi di spedizione per l'indirizzo cliente
export const estimateShipping = (t: string, address: Address) =>
  req<ShippingMethod[]>("/carts/mine/estimate-shipping-methods", {
    method: "POST", body: JSON.stringify({ address }),
  }, t);

export interface ShippingMethod {
  carrier_code: string; method_code: string;
  carrier_title: string; method_title: string;
  amount: number; price_incl_tax: number; available: boolean; error_message: string;
}

// 6. Imposta la spedizione → ritorna metodi di pagamento + totali
export const setShippingInformation = (
  t: string, address: Address, carrier: string, method: string,
) => req<ShippingInfoResult>("/carts/mine/shipping-information", {
  method: "POST",
  body: JSON.stringify({
    addressInformation: {
      shipping_address: address,
      shipping_carrier_code: carrier,
      shipping_method_code: method,
    },
  }),
}, t);

export interface ShippingInfoResult {
  payment_methods: { code: string; title: string }[];
  totals: Record<string, unknown>;
}

// 9. Parametri: order_type dropshipping + commento → ritorna gli accordi da accettare
export const syncParams = (t: string, comment: string, orderType: "own" | "dropshipping") =>
  req<Agreement[]>("/activ-checkout/synchronizeQuoteParams", {
    method: "POST", body: JSON.stringify({ params: { comment, order_type: orderType } }),
  }, t);

export interface Agreement { id: number; name: string; is_required: boolean; }

// 7. Imposta il metodo di pagamento (verso ActiveShop)
export const setPaymentInformation = (t: string, cartId: number, method: string) =>
  req("/carts/mine/set-payment-information", {
    method: "POST", body: JSON.stringify({ cartId, paymentMethod: { method } }),
  }, t);

// 12. Crea l'ordine → ritorna orderId
export const placeOrder = (
  t: string, method: string, agreementIds: number[], externalNumber: string, notificationEmail: string,
) => req<string>("/carts/mine/payment-information", {
  method: "POST",
  body: JSON.stringify({
    paymentMethod: {
      method,
      extension_attributes: {
        agreement_ids: agreementIds,
        external_number: externalNumber,
        notification_email: notificationEmail,
      },
    },
  }),
}, t);

// 13-14. Tracking e documenti (fatture)
export const orderTracking = (t: string, orderIds: string[]) =>
  req<TrackingInfo[]>("/orderTracking", { method: "POST", body: JSON.stringify({ orderIds }) }, t);

export const orderDocuments = (t: string, orderIds: string[]) =>
  req<DocumentInfo[]>("/orderDocuments", { method: "POST", body: JSON.stringify({ orderIds }) }, t);

export interface TrackingInfo {
  order_id: string; order_status: string; carrier: string | null;
  tracking_number: string | null; delivered_at: string | null; tracking_url: string | null;
}
export interface DocumentInfo {
  order_increment_id: string; document_number: string; document_type: string;
  issue_date: string; net_value: number; gross_value: number; currency: string;
}

// ─────────────────────────────────────────────────────────────
// Orchestratore: piazza un ordine dropshipping completo
// ─────────────────────────────────────────────────────────────
export async function placeDropshipOrder(input: PlaceOrderInput): Promise<{ orderId: string; totals: unknown }> {
  const currency = input.currency ?? "EUR";
  const t = await getToken();

  const quoteId = await createCart(t);
  await clearCart(t); // carrello pulito prima di comporre l'ordine reale
  for (const l of input.lines) await addItem(t, quoteId, l.sku, l.qty);

  await setCurrency(t, currency);

  // Scegli il metodo di spedizione: preferiamo il più economico disponibile all'indirizzo IT.
  const methods = (await estimateShipping(t, input.shipping)).filter(m => m.available);
  if (!methods.length) throw new Error("Nessun metodo di spedizione disponibile per l'indirizzo cliente.");
  const ship = methods.sort((a, b) => a.price_incl_tax - b.price_incl_tax)[0];

  const shipInfo = await setShippingInformation(t, input.shipping, ship.carrier_code, ship.method_code);

  // order_type dropshipping + accordi obbligatori
  const agreements = await syncParams(t, input.comment ?? "", "dropshipping");
  const agreementIds = agreements.filter(a => a.is_required).map(a => a.id);

  // Metodo con cui PAGHIAMO ActiveShop (da confermare col fornitore).
  const payMethod = input.supplierPaymentMethod
    ?? shipInfo.payment_methods[0]?.code
    ?? "banktransfer";

  await setPaymentInformation(t, quoteId, payMethod);
  const orderId = await placeOrder(t, payMethod, agreementIds, input.externalNumber, input.notificationEmail);

  return { orderId, totals: shipInfo.totals };
}

// ─────────────────────────────────────────────────────────────


/* ===== stripe-webhook ===== */
/**
 * stripe-webhook — riceve gli eventi Stripe.
 * Su 'checkout.session.completed': segna l'ordine PAGATO, genera l'XML EasyFatt,
 * invia l'email di conferma. L'invio ad ActiveShop resta MANUALE (vedi submit-to-supplier)
 * finché SUBMIT_AUTO non è "true" (default: spento, per sicurezza — niente ordini reali nei test).
 *
 * Secret:
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (automatici)
 *   RESEND_API_KEY        (per email; opzionale)
 *   ADMIN_EMAIL           (dove ricevi la notifica ordine)
 *   SUBMIT_AUTO           ("true" per inviare automaticamente ad ActiveShop; default spento)
 */

Deno.serve(async (req) => {
  const sig = req.headers.get("stripe-signature");
  if (!sig) return new Response("no signature", { status: 400 });

  const stripe = new Stripe(env("STRIPE_SECRET_KEY"), { apiVersion: "2024-12-18.acacia" });
  const supa = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

  let event: Stripe.Event;
  const raw = await req.text();
  try {
    event = await stripe.webhooks.constructEventAsync(raw, sig, env("STRIPE_WEBHOOK_SECRET"));
  } catch (e) {
    console.error("Firma webhook non valida:", e);
    return new Response("bad signature", { status: 400 });
  }

  // Idempotenza: se già visto, esci
  const { error: dupErr } = await supa.from("webhook_events")
    .insert({ id: event.id, type: event.type });
  if (dupErr) return new Response("ok (duplicato)", { status: 200 });

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.order_id;
    const platformFee = session.metadata?.platform_fee_eur; // commissione piattaforma (solo se Connect attivo)
    if (orderId) {
      await supa.from("orders").update({
        status: "paid",
        paid_at: new Date().toISOString(),
        stripe_payment_intent: String(session.payment_intent ?? ""),
      }).eq("id", orderId);

      // Carica ordine + righe per EasyFatt / email
      const { data: order } = await supa.from("orders").select("*").eq("id", orderId).single();
      const { data: items } = await supa.from("order_items").select("*").eq("order_id", orderId);

      if (order && items) {
        // ===== Fornitori: raggruppa gli articoli per fornitore (campo "sup" del catalogo; default ActiveShop) =====
        let catalog: Map<string, CatalogItem> | null = null;
        try { catalog = await loadCatalog(); }
        catch (e) { console.error("Catalogo non caricato (fornitore=default ActiveShop):", e); }
        const SUPPLIERS: Record<string, { name: string; mode: "auto" | "manual" }> = {
          activeshop: { name: "ActiveShop", mode: "auto" },
          weelko: { name: "Weelko", mode: "manual" },
        };
        const supOf = (sku: string): string => {
          const s = catalog?.get(String(sku))?.sup;
          return s && SUPPLIERS[s] ? s : "activeshop";
        };
        const groups = new Map<string, any[]>();
        for (const it of items) {
          const s = supOf(it.sku);
          if (!groups.has(s)) groups.set(s, []);
          groups.get(s)!.push(it);
        }
        const supplierKeys = [...groups.keys()];
        const nShipments = supplierKeys.length;

        // XML EasyFatt (I = fattura se richiesta, C = corrispettivo) — documento fiscale COMPLETO (tutti i fornitori)
        const rows: EasyfattRow[] = items.map((it) => ({
          code: it.sku, description: it.name, qty: it.qty,
          price: Number(it.unit_price_eur), vatPercent: 22,
        }));
        const xml = buildEasyfattXml({
          documentType: order.wants_invoice ? "I" : "C",
          date: new Date().toISOString().slice(0, 10),
          customerName: order.company_name ||
            [order.customer_first, order.customer_last].filter(Boolean).join(" ") || order.customer_email,
          customerAddress: order.ship_street, customerPostcode: order.ship_postcode,
          customerCity: order.ship_city, customerProvince: order.ship_province,
          customerCountry: order.ship_country, customerVat: order.vat_number,
          customerTaxCode: order.tax_code, customerEmail: order.customer_email,
          customerSdi: order.sdi_code, customerPec: order.pec,
          rows, shippingCost: Number(order.shipping_eur), shippingVatPercent: 22,
          externalNumber: order.external_number,
        });
        // Salva l'XML come nota (recupero manuale) — in futuro: upload su Storage / invio a EasyFatt
        await supa.from("orders").update({ notes: xml }).eq("id", orderId);

        // ===== Email ADMIN (Resend): articoli DIVISI per fornitore + XML allegato =====
        const resendKey = Deno.env.get("RESEND_API_KEY");
        const adminEmail = Deno.env.get("ADMIN_EMAIL");
        if (resendKey && adminEmail) {
          // --- helper per l'email HTML (brand FM Design: nero/oro, spigoli vivi) ---
          const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
          const eur = (n: unknown) => Number(n).toFixed(2).replace(".", ",") + " \u20AC";
          const SUP_UI: Record<"auto" | "manual", { color: string; badge: string }> = {
            auto: { color: "#2e7d4f", badge: "INOLTRO AUTOMATICO" },
            manual: { color: "#a23a2a", badge: "DA ORDINARE A MANO" },
          };

          // versione TESTO (fallback per client senza HTML)
          const sections = supplierKeys.map((s) => {
            const meta = SUPPLIERS[s];
            const head = meta.mode === "auto"
              ? `=== ${meta.name} — INOLTRO AUTOMATICO AL FORNITORE (nessuna azione) ===`
              : `=== ${meta.name} — DA ORDINARE A MANO su ${meta.name}, spedizione al cliente ===`;
            const body = groups.get(s)!.map((i) => `   ${i.qty}x ${i.name} (${i.sku})`).join("\n");
            return `${head}\n${body}`;
          }).join("\n\n");
          const mixNote = nShipments > 1
            ? `\n\n/!\\ ORDINE MISTO: ${nShipments} fornitori -> ${nShipments} spedizioni separate al cliente.`
            : "";
          // base64 UTF-8 sicuro dell'XML da allegare
          const bytes = new TextEncoder().encode(xml);
          let bin = "";
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          const xmlB64 = btoa(bin);
          const docLabel = order.wants_invoice ? "fattura" : "corrispettivo";
          const fRow = (l: string, v: string) => v ? `<tr><td style="font:400 12px Arial,Helvetica,sans-serif;color:#8a6d35;padding:3px 16px 3px 0;white-space:nowrap;vertical-align:top;">${l}</td><td style="font:700 13px Arial,Helvetica,sans-serif;color:#111;padding:3px 0;">${esc(v)}</td></tr>` : "";
          const fName = [order.customer_first, order.customer_last].filter(Boolean).join(" ");
          const fatturaBlock = order.wants_invoice ? `<tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;background:#fbf3e2;border:2px solid #c8a96e;"><tr><td style="padding:15px 18px;"><div style="font:800 15px Arial,Helvetica,sans-serif;letter-spacing:.5px;color:#8a6d35;text-transform:uppercase;">&#128203; Il cliente ha richiesto la FATTURA</div><div style="font:400 12px Arial,Helvetica,sans-serif;color:#9a7b3f;margin-top:2px;">Dati per l'emissione in EasyFatt</div><table cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:11px;">${fRow("Ragione sociale", order.company_name)}${fRow("P.IVA", order.vat_number)}${fRow("Codice Fiscale", order.tax_code)}${fRow("Codice SDI", order.sdi_code)}${fRow("PEC", order.pec)}${fRow("Intestatario", fName)}${fRow("Email", order.customer_email)}</table></td></tr></table></td></tr>` : "";
          const fatturaText = order.wants_invoice ? `\n===== FATTURA RICHIESTA =====\n${[["Ragione sociale", order.company_name], ["P.IVA", order.vat_number], ["Codice Fiscale", order.tax_code], ["Codice SDI", order.sdi_code], ["PEC", order.pec], ["Intestatario", fName]].filter(([, v]) => v).map(([l, v]) => `  ${l}: ${v}`).join("\n")}\n=============================\n` : "";

          // versione HTML brandizzata (header nero + fascia oro; card fornitore colorate)
          const supplierCards = supplierKeys.map((s) => {
            const meta = SUPPLIERS[s];
            const ui = SUP_UI[meta.mode];
            const sub = meta.mode === "auto"
              ? "Nessuna azione: l'ordine viene inoltrato in automatico al fornitore."
              : `Da ordinare a mano su ${esc(meta.name)} e spedire al cliente.`;
            const prodRows = groups.get(s)!.map((i) =>
              `<tr><td style="padding:9px 0;border-bottom:1px solid #e6e3de;font:400 14px Arial,Helvetica,sans-serif;color:#111;"><strong>${esc(i.qty)}&#215;</strong> ${esc(i.name)}<div style="font:400 11px Arial,Helvetica,sans-serif;color:#9a9a9a;letter-spacing:1px;margin-top:2px;">COD. ${esc(i.sku)}</div></td><td align="right" style="padding:9px 0;border-bottom:1px solid #e6e3de;font:700 14px Arial,Helvetica,sans-serif;color:#111;white-space:nowrap;vertical-align:top;">${eur(i.line_total_eur)}</td></tr>`
            ).join("");
            return `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:0 0 16px;background:#ffffff;border:1px solid #e0ddd8;border-left:5px solid ${ui.color};"><tr><td style="background:${ui.color};padding:11px 16px;"><span style="font:700 13px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#ffffff;text-transform:uppercase;">${esc(meta.name)}</span><span style="float:right;font:700 10px Arial,Helvetica,sans-serif;letter-spacing:1px;color:${ui.color};background:#ffffff;padding:4px 8px;text-transform:uppercase;">${ui.badge}</span></td></tr><tr><td style="padding:8px 16px;background:#faf9f7;font:600 11px Arial,Helvetica,sans-serif;letter-spacing:.3px;color:#6a6a6a;border-bottom:1px solid #eceae6;">${sub}</td></tr><tr><td style="padding:2px 16px 12px;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${prodRows}</table></td></tr></table>`;
          }).join("");

          const mixBanner = nShipments > 1
            ? `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:0 0 16px;"><tr><td style="background:#f6ecd0;border:1px solid #e0c97a;padding:12px 16px;font:700 13px Arial,Helvetica,sans-serif;letter-spacing:.5px;color:#7a5f30;">ORDINE MISTO &#8212; ${nShipments} fornitori, ${nShipments} spedizioni separate al cliente</td></tr></table>`
            : "";

          const shipName = esc([order.customer_first, order.customer_last].filter(Boolean).join(" "));
          const brandHeader = `<tr><td style="background:#111111;padding:22px 24px;" align="center"><span style="font:800 22px Arial,Helvetica,sans-serif;letter-spacing:7px;color:#f5f5f5;text-transform:uppercase;">FM&#160;DESIGN</span><span style="font:700 10px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#111111;background:#c8a96e;padding:3px 7px;margin-left:6px;">SHOP</span></td></tr>`;
          const adminHtml = `<div style="margin:0;padding:24px 0;background:#b0b0b0;font-family:Arial,Helvetica,sans-serif;"><table width="600" cellpadding="0" cellspacing="0" role="presentation" align="center" style="border-collapse:collapse;width:600px;max-width:100%;margin:0 auto;background:#f5f5f5;">${brandHeader}<tr><td style="padding:20px 24px;border-bottom:3px solid #c8a96e;"><div style="font:700 12px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#8a8a8a;text-transform:uppercase;">Nuovo ordine pagato</div><div style="font:800 26px Arial,Helvetica,sans-serif;color:#111111;margin-top:3px;letter-spacing:1px;">${esc(order.external_number)}</div><table cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:12px;"><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Cliente</td><td style="font:600 13px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;">${esc(order.customer_email)}</td></tr><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Totale</td><td style="font:800 16px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;">${eur(order.total_eur)} <span style="font:400 11px Arial,Helvetica,sans-serif;color:#999;">IVA incl.</span></td></tr><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Documento</td><td style="font:600 13px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;text-transform:capitalize;">${esc(docLabel)}</td></tr></table></td></tr>${fatturaBlock}<tr><td style="padding:20px 24px 4px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:12px;">Prodotti per fornitore</div>${mixBanner}${supplierCards}</td></tr><tr><td style="padding:8px 24px 18px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:6px;">Spedizione a</div><div style="font:400 13px Arial,Helvetica,sans-serif;color:#444;line-height:1.5;">${shipName ? shipName + "<br>" : ""}${esc(order.ship_street)}<br>${esc(order.ship_postcode)} ${esc(order.ship_city)} ${esc(order.ship_province)}<br>${esc(order.customer_email)}</div></td></tr><tr><td style="background:#111111;padding:14px 24px;font:400 12px Arial,Helvetica,sans-serif;color:#bbbbbb;line-height:1.5;">In allegato <strong style="color:#c8a96e;">${esc(order.external_number)}.xml</strong> da importare in Danea EasyFatt<br>Strumenti &#9656; Importa &#9656; Documenti, tracciato "EasyfattDocuments".</td></tr></table></div>`;

          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: (Deno.env.get("SHOP_FROM") || "FM Design Shop <onboarding@resend.dev>"),
              to: [adminEmail],
              subject: `Nuovo ordine ${order.external_number} — ${order.total_eur} EUR${nShipments > 1 ? " (MISTO)" : ""}`,
              html: adminHtml,
              text: `Ordine PAGATO ${order.external_number}\nCliente: ${order.customer_email}\nTotale: ${order.total_eur} EUR\nDocumento: ${docLabel}\n${fatturaText}\nPRODOTTI PER FORNITORE:\n\n${sections}${mixNote}\n\nSpedizione a:\n${order.customer_first ?? ""} ${order.customer_last ?? ""}\n${order.ship_street ?? ""} ${order.ship_postcode ?? ""} ${order.ship_city ?? ""} ${order.ship_province ?? ""}\n\nIn allegato l'XML da importare in Danea EasyFatt (Strumenti > Importa > Documenti, tracciato "EasyfattDocuments").`,
              attachments: [{ filename: `${order.external_number}.xml`, content: xmlB64 }],
            }),
          }).catch((e) => console.error("Email admin fallita:", e));

          // ===== Email CLIENTE: conferma d'ordine (OGNI ordine) =====
          // Richiede un mittente verificato su Resend (SHOP_FROM). Senza, si salta
          // (onboarding@resend.dev puo' inviare solo al titolare, non ai clienti).
          const shopFrom = Deno.env.get("SHOP_FROM");
          if (shopFrom && order.customer_email) {
            const hi = order.customer_first ? " " + esc(order.customer_first) : "";
            // Righe prodotti (tutti insieme, SENZA distinzione per fornitore — il cliente non deve vederla)
            const custRows = items.map((i) =>
              `<tr><td style="padding:10px 0;border-bottom:1px solid #e6e3de;font:400 14px Arial,Helvetica,sans-serif;color:#111;"><strong>${esc(i.qty)}&#215;</strong> ${esc(i.name)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6e3de;font:700 14px Arial,Helvetica,sans-serif;color:#111;white-space:nowrap;vertical-align:top;">${eur(i.line_total_eur)}</td></tr>`
            ).join("");
            const subtotalRow = `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Subtotale</td><td align="right" style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#111;">${eur(order.subtotal_eur)}</td></tr>`;
            const shipRow = Number(order.shipping_eur) > 0
              ? `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Spedizione</td><td align="right" style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#111;">${eur(order.shipping_eur)}</td></tr>`
              : `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Spedizione</td><td align="right" style="padding:3px 0;font:600 13px Arial,Helvetica,sans-serif;color:#2e7d4f;">Gratuita</td></tr>`;
            const mixNoteHtml = nShipments > 1
              ? `<tr><td style="padding:4px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;"><tr><td style="background:#f6ecd0;border:1px solid #e0c97a;padding:11px 15px;font:600 13px Arial,Helvetica,sans-serif;color:#7a5f30;line-height:1.5;">Il tuo ordine arriver&agrave; in <strong>${nShipments} spedizioni separate</strong> (magazzini diversi) &mdash; nessun costo aggiuntivo. Ti avviseremo a ogni partenza.</td></tr></table></td></tr>`
              : "";
            const invoiceNote = order.wants_invoice
              ? `<p style="font:400 12px Arial,Helvetica,sans-serif;color:#888;line-height:1.5;margin:14px 0 0;">Hai richiesto la <strong>fattura</strong>: te la invieremo dopo l'elaborazione dell'ordine.</p>`
              : "";
            const customerHtml = `<div style="margin:0;padding:24px 0;background:#b0b0b0;font-family:Arial,Helvetica,sans-serif;"><table width="600" cellpadding="0" cellspacing="0" role="presentation" align="center" style="border-collapse:collapse;width:600px;max-width:100%;margin:0 auto;background:#f5f5f5;">${brandHeader}<tr><td style="padding:26px 24px 8px;"><div style="font:800 21px Arial,Helvetica,sans-serif;color:#111;letter-spacing:.5px;">Grazie per il tuo ordine${hi}!</div><div style="font:700 13px Arial,Helvetica,sans-serif;color:#c8a96e;letter-spacing:1px;margin-top:4px;">${esc(order.external_number)}</div><p style="font:400 14px Arial,Helvetica,sans-serif;color:#444;line-height:1.6;margin:14px 0 0;">Abbiamo ricevuto il tuo pagamento. Ecco il riepilogo del tuo ordine:</p></td></tr>${mixNoteHtml}<tr><td style="padding:12px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${custRows}</table><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:12px;">${subtotalRow}${shipRow}<tr><td style="padding:8px 0 0;border-top:2px solid #111;font:800 15px Arial,Helvetica,sans-serif;color:#111;">Totale</td><td align="right" style="padding:8px 0 0;border-top:2px solid #111;font:800 18px Arial,Helvetica,sans-serif;color:#111;">${eur(order.total_eur)}</td></tr><tr><td></td><td align="right" style="font:400 11px Arial,Helvetica,sans-serif;color:#999;padding-top:2px;">IVA inclusa</td></tr></table>${invoiceNote}</td></tr><tr><td style="padding:16px 24px 20px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:6px;">Spedizione a</div><div style="font:400 13px Arial,Helvetica,sans-serif;color:#444;line-height:1.5;">${shipName ? shipName + "<br>" : ""}${esc(order.ship_street)}<br>${esc(order.ship_postcode)} ${esc(order.ship_city)} ${esc(order.ship_province)}</div></td></tr><tr><td style="background:#111111;padding:16px 24px;" align="center"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#c8a96e;text-transform:uppercase;">FM Design</div><div style="font:400 11px Arial,Helvetica,sans-serif;color:#999;margin-top:6px;">Per assistenza, rispondi a questa email.</div></td></tr></table></div>`;
            const custText = `Ciao${order.customer_first ? " " + order.customer_first : ""},\n\ngrazie per il tuo ordine ${order.external_number}! Abbiamo ricevuto il pagamento.\n\nRIEPILOGO:\n${items.map((i) => `  ${i.qty}x ${i.name} — ${Number(i.line_total_eur).toFixed(2)} EUR`).join("\n")}\n\nSubtotale: ${Number(order.subtotal_eur).toFixed(2)} EUR\nSpedizione: ${Number(order.shipping_eur) > 0 ? Number(order.shipping_eur).toFixed(2) + " EUR" : "Gratuita"}\nTotale: ${Number(order.total_eur).toFixed(2)} EUR (IVA inclusa)\n${nShipments > 1 ? `\nIl tuo ordine arrivera' in ${nShipments} spedizioni separate (magazzini diversi), senza costi aggiuntivi. Ti avviseremo a ogni partenza.\n` : ""}\nSpedizione a:\n${order.customer_first ?? ""} ${order.customer_last ?? ""}\n${order.ship_street ?? ""} ${order.ship_postcode ?? ""} ${order.ship_city ?? ""} ${order.ship_province ?? ""}\n${order.wants_invoice ? "\nFattura richiesta: te la invieremo dopo l'elaborazione.\n" : ""}\nPer assistenza, rispondi a questa email.\n\nGrazie,\nFM Design`;
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                from: shopFrom,
                to: [order.customer_email],
                subject: `Conferma ordine ${order.external_number} — FM Design`,
                html: customerHtml,
                text: custText,
              }),
            }).catch((e) => console.error("Email cliente fallita:", e));
          }
        }

        // ===== Inoltro automatico: SOLO articoli ActiveShop (Weelko e altri = ordine manuale) =====
        if (Deno.env.get("SUBMIT_AUTO") === "true") {
          const activeItems = groups.get("activeshop") ?? [];
          if (activeItems.length) {
            try {
              const res = await placeDropshipOrder({
                lines: activeItems.map((i) => ({ sku: i.sku, qty: i.qty })),
                shipping: {
                  firstname: order.customer_first ?? "Cliente",
                  lastname: order.customer_last ?? order.external_number,
                  street: [order.ship_street ?? ""], city: order.ship_city ?? "",
                  postcode: order.ship_postcode ?? "", country_id: order.ship_country ?? "IT",
                  telephone: order.customer_phone ?? "0000000000", email: order.customer_email,
                },
                externalNumber: order.external_number,
                notificationEmail: order.customer_email,
                currency: "EUR",
                // Metodo con cui FM paga ActiveShop (lo stesso degli ordini manuali).
                // Default "banktransfer" (bonifico / in conto); override col secret ACTIVESHOP_PAY_METHOD.
                supplierPaymentMethod: Deno.env.get("ACTIVESHOP_PAY_METHOD") || "banktransfer",
              });
              // "submitted_to_supplier" solo se TUTTO l'ordine e' ActiveShop; se misto resta "paid".
              const fullyActive = nShipments === 1 && supplierKeys[0] === "activeshop";
              await supa.from("orders").update({
                status: fullyActive ? "submitted_to_supplier" : "paid",
                activeshop_order_id: res.orderId,
                submitted_at: new Date().toISOString(),
              }).eq("id", orderId);
            } catch (e) {
              console.error("Invio ActiveShop fallito (ordine resta 'paid'):", e);
            }
          }
        }
      }
    }
  }

  return new Response("ok", { status: 200 });
});