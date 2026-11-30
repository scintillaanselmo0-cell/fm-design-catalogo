/**
 * activeshop-calibrate — DIAGNOSTICA (sola lettura).
 *
 * Misura le tariffe di spedizione REALI verso l'Italia a diversi pesi, così da calibrare
 * la tabella locale dello shop sui prezzi veri dell'account FM.
 * Per ogni peso: svuota il carrello → aggiunge 1 prodotto di quel peso → valuta EUR →
 * chiede la spedizione → prende il metodo più economico. NON crea ordini.
 *
 * Deploy (Dashboard → Edge Functions → nuova funzione "activeshop-calibrate" → incolla → Verify JWT OFF).
 * Secret: ACTIVESHOP_USER / ACTIVESHOP_PASS (già impostati).
 * Aprila nel browser:
 *   https://<project-ref>.supabase.co/functions/v1/activeshop-calibrate
 * Poi incolla il JSON in chat. (Eliminabile dopo.)
 */
const HOST = "https://b2b.activeshop.com.pl";
const STORE = "B2B_PL_pl";
const BASE = `${HOST}/rest/${STORE}/V1`;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };

// Prodotti rappresentativi (in stock) scelti per peso
const PROBES = [
  { kg: 1, sku: "155344" },
  { kg: 5, sku: "152217" },
  { kg: 15, sku: "124716" },
  { kg: 30, sku: "124724" },
  { kg: 60, sku: "155376" },
];
const ADDRESS = { firstname: "Mario", lastname: "Rossi", street: ["Via Roma", "42"], city: "Napoli", postcode: "80100", country_id: "IT", region: "NA", telephone: "0810000000" };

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
  const items = await api("/carts/mine/items", null, token, "GET");
  for (const it of items || []) if (it?.item_id != null) await api(`/carts/mine/items/${it.item_id}`, null, token, "DELETE");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const out: Record<string, unknown> = {};
  const results: any[] = [];
  try {
    const token = await api("/integration/customer/token", { username: env("ACTIVESHOP_USER"), password: env("ACTIVESHOP_PASS") });
    const quoteId = await api("/carts/mine", null, token);
    await api("/activ-checkout/set-currency", { currencyCode: "EUR" }, token);
    for (const p of PROBES) {
      try {
        await clearCart(token);
        await api("/carts/mine/items", { cartItem: { sku: p.sku, qty: 1, quote_id: quoteId } }, token);
        await api("/activ-checkout/set-currency", { currencyCode: "EUR" }, token);
        const methods = (await api("/carts/mine/estimate-shipping-methods", { address: ADDRESS }, token) || []).filter((m: any) => m.available);
        const cheapest = methods.sort((a: any, b: any) => a.price_incl_tax - b.price_incl_tax)[0];
        results.push({
          peso_kg: p.kg, sku: p.sku,
          corriere: cheapest ? cheapest.carrier_title : null,
          spedizione_netto: cheapest ? cheapest.amount : null,
          spedizione_ivato: cheapest ? cheapest.price_incl_tax : null,
          tutti_i_metodi: methods.map((m: any) => ({ c: m.carrier_title, netto: m.amount, ivato: m.price_incl_tax })),
        });
      } catch (e) {
        results.push({ peso_kg: p.kg, sku: p.sku, errore: String((e as Error).message) });
      }
    }
    await clearCart(token);
    out.ok = true;
    out.tariffe = results;
    out.nota = "Nessun ordine creato. Incolla questo risultato in chat per calibrare la tabella.";
  } catch (e) {
    out.ok = false;
    out.errore = String((e as Error).message);
  }
  return new Response(JSON.stringify(out, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
});
