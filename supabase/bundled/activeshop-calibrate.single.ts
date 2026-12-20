/**
 * activeshop-calibrate — DIAGNOSTICA (sola lettura).
 *
 * Misura le tariffe di spedizione REALI di ActiveShop verso l'Italia, a diversi pesi e ZONE
 * (Nord / Sud / Isole), per calibrare la tabella locale dello shop sui prezzi veri.
 * Per ogni zona × peso: svuota il carrello → aggiunge 1 prodotto → valuta EUR →
 * chiede la spedizione → prende il metodo piu' economico. NON crea ordini.
 *
 * Deploy (Dashboard → Edge Functions → nuova funzione "activeshop-calibrate" → incolla → Verify JWT OFF).
 * Secret: ACTIVESHOP_USER / ACTIVESHOP_PASS (gia' impostati).
 * Aprila:  https://<project-ref>.supabase.co/functions/v1/activeshop-calibrate
 */
const HOST = "https://b2b.activeshop.com.pl";
const STORE = "B2B_PL_pl";
const BASE = `${HOST}/rest/${STORE}/V1`;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };

// Prodotti ActiveShop rappresentativi (in stock) per peso
const PROBES = [
  { kg: 2, sku: "122351" },
  { kg: 8, sku: "123744" },
  { kg: 20, sku: "124577" },
  { kg: 40, sku: "122678" },
  { kg: 70, sku: "113558" },
  { kg: 100, sku: "124725" },
];
// Destinazioni per zona
const ADDRESSES = [
  { zona: "nord",  a: { firstname: "M", lastname: "R", street: ["Via Dante", "7"], city: "Milano", postcode: "20121", country_id: "IT", region: "MI", telephone: "0200000000" } },
  { zona: "sud",   a: { firstname: "M", lastname: "R", street: ["Corso Garibaldi", "1"], city: "Reggio Calabria", postcode: "89125", country_id: "IT", region: "RC", telephone: "0965000000" } },
  { zona: "isole", a: { firstname: "M", lastname: "R", street: ["Via Roma", "1"], city: "Palermo", postcode: "90133", country_id: "IT", region: "PA", telephone: "0910000000" } },
];

function env(k: string): string {
  const v = (globalThis as any).Deno?.env?.get?.(k);
  if (!v) throw new Error(`Secret mancante: ${k}`);
  return v;
}
async function api(path: string, body: unknown, token?: string, method = "POST"): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body != null ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} @ ${path}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
async function clearCart(token: string) {
  try {
    const items = await api("/carts/mine/items", null, token, "GET");
    for (const it of items || []) {
      if (it?.item_id != null) {
        try { await api(`/carts/mine/items/${it.item_id}`, null, token, "DELETE"); } catch (_) { /* gia' rimosso */ }
      }
    }
  } catch (_) { /* carrello gia' vuoto o non leggibile */ }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const out: Record<string, unknown> = {};
  const results: any[] = [];
  try {
    const token = await api("/integration/customer/token", { username: env("ACTIVESHOP_USER"), password: env("ACTIVESHOP_PASS") });
    const quoteId = await api("/carts/mine", null, token);
    for (const p of PROBES) {
      const row: any = { peso_kg: p.kg, sku: p.sku };
      try {
        await clearCart(token);
        await api("/carts/mine/items", { cartItem: { sku: p.sku, qty: 1, quote_id: quoteId } }, token);
        await api("/activ-checkout/set-currency", { currencyCode: "EUR" }, token);
        for (const dest of ADDRESSES) {
          try {
            const methods = (await api("/carts/mine/estimate-shipping-methods", { address: dest.a }, token) || []).filter((m: any) => m.available);
            const cheapest = methods.sort((a: any, b: any) => a.price_incl_tax - b.price_incl_tax)[0];
            row[dest.zona] = cheapest ? { ivato: cheapest.price_incl_tax, corriere: cheapest.carrier_title } : null;
          } catch (e) {
            row[dest.zona] = { errore: String((e as Error).message).slice(0, 120) };
          }
        }
      } catch (e) {
        row.errore = String((e as Error).message).slice(0, 150);
      }
      results.push(row);
    }
    await clearCart(token);
    out.ok = true;
    out.tariffe = results;
    out.nota = "Nessun ordine creato. Prezzi IVA inclusa, corriere piu' economico per zona.";
  } catch (e) {
    out.ok = false;
    out.errore = String((e as Error).message);
  }
  return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
});
