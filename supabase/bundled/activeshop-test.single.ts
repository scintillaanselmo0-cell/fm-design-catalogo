/**
 * activeshop-test — DIAGNOSTICA (sola lettura).
 *
 * Verifica che l'account dipendente sia davvero abilitato all'API Checkout:
 *   login (token) → crea un preventivo → aggiunge 1 articolo → valuta EUR →
 *   chiede le tariffe di spedizione reali verso un indirizzo italiano.
 * NON crea nessun ordine (si ferma prima del "place order"): resta solo un preventivo.
 *
 * Deploy (Dashboard Supabase → Edge Functions → crea "activeshop-test" → incolla → Verify JWT OFF).
 * Secret necessari: ACTIVESHOP_USER (email account dipendente) e ACTIVESHOP_PASS (password).
 * Poi aprilo nel browser:
 *   https://<project-ref>.supabase.co/functions/v1/activeshop-test
 *   (opzionale ?sku=105379&qty=1 per provare un prodotto specifico)
 *
 * Quando hai finito di testare, puoi eliminare questa funzione.
 */
const HOST = "https://b2b.activeshop.com.pl";
const STORE = "B2B_PL_pl";
const BASE = `${HOST}/rest/${STORE}/V1`;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function env(k: string): string {
  const v = (globalThis as any).Deno?.env?.get?.(k);
  if (!v) throw new Error(`Secret mancante: ${k}`);
  return v;
}

async function api(path: string, body: unknown, token?: string): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} @ ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const sku = url.searchParams.get("sku") || "105379";
  const qty = Number(url.searchParams.get("qty") || "1");
  const out: Record<string, unknown> = { steps: [] as string[] };
  const steps = out.steps as string[];

  try {
    // 1. Login → token
    const token = await api("/integration/customer/token", {
      username: env("ACTIVESHOP_USER"),
      password: env("ACTIVESHOP_PASS"),
    });
    steps.push("1. Login/token: OK");

    // 2. Crea preventivo (quote)
    const quoteId = await api("/carts/mine", null, token);
    steps.push(`2. Preventivo creato: #${quoteId}`);

    // 3. Aggiungi 1 articolo
    const item = await api("/carts/mine/items", { cartItem: { sku, qty, quote_id: quoteId } }, token);
    steps.push(`3. Articolo ${sku}: "${item?.name ?? "?"}" prezzo ${item?.price ?? "?"}`);

    // 4. Imposta valuta EUR
    await api("/activ-checkout/set-currency", { currencyCode: "EUR" }, token);
    steps.push("4. Valuta EUR: OK");

    // 5. Tariffe di spedizione reali verso l'Italia (indirizzo di test)
    const address = {
      firstname: "Mario", lastname: "Rossi",
      street: ["Via Roma", "42"], city: "Napoli", postcode: "80100",
      country_id: "IT", region: "NA", telephone: "0810000000",
    };
    const methods = await api("/carts/mine/estimate-shipping-methods", { address }, token);
    steps.push("5. Spedizione Italia: OK");
    out.spedizioni_IT = (methods || []).map((m: any) => ({
      corriere: m.carrier_title, metodo: m.method_title,
      prezzo_netto: m.amount, prezzo_ivato: m.price_incl_tax,
      disponibile: m.available,
    }));

    out.ok = true;
    out.nota = "NESSUN ordine creato: resta solo un preventivo. L'API è attiva e funzionante.";
  } catch (e) {
    out.ok = false;
    out.errore = String((e as Error).message);
    out.suggerimento = "Se l'errore è su 'token': credenziali o abilitazione API non ancora attive. Se è sullo 'sku': prova un altro ?sku=.";
  }

  return new Response(JSON.stringify(out, null, 2), {
    headers: { ...CORS, "Content-Type": "application/json" },
  });
});
