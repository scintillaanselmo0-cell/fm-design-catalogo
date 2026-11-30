# FM Design Shop — Backend (Supabase + Stripe)

Backend e-commerce dello shop. Il frontend statico (`/shop/`) chiama la Edge Function
`create-checkout`, che ricalcola i prezzi **lato server** dal catalogo pubblico
(`shop-data/index.json`), crea l'ordine `pending_payment` e apre **Stripe Checkout**.
Al pagamento, `stripe-webhook` segna l'ordine `paid`, genera l'XML **EasyFatt** e invia
l'email di notifica. L'inoltro ad **ActiveShop** resta **SPENTO** finché `SUBMIT_AUTO="true"`.

Stato: **test mode**. Niente chiavi live, niente ordini reali al fornitore.

## Componenti
- `functions/create-checkout` — crea sessione Stripe + ordine pending (prezzi server-side, check stock).
- `functions/stripe-webhook` — `checkout.session.completed` → ordine `paid`, XML EasyFatt in `orders.notes`, email Resend, (opzionale) invio ActiveShop.
- `functions/_shared/` — `util.ts` (catalogo/CORS), `easyfatt.ts` (XML Danea), `activeshop.ts` (Checkout API B2B).
- `schema.sql` — tabelle `orders`, `order_items`, `webhook_events` (+ RLS).

## Deploy (una tantum)

Prerequisiti: Node + [Supabase CLI](https://supabase.com/docs/guides/cli), account Stripe in **Test mode**.

```bash
# 1. Login e link al progetto
supabase login
supabase link --project-ref ooitmnhacdotfhoaxuni

# 2. Applica lo schema DB (sul progetto remoto)
#    (oppure incolla schema.sql nella SQL Editor del dashboard Supabase)
supabase db push            # se usi le migration
# in alternativa: Dashboard → SQL Editor → incolla supabase/schema.sql → Run

# 3. Imposta i SECRET (mai nel codice!) — valori TEST
supabase secrets set \
  STRIPE_SECRET_KEY=sk_test_xxx \
  STRIPE_WEBHOOK_SECRET=whsec_xxx \
  SHOP_URL=https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop \
  ADMIN_EMAIL=tua@email.it \
  # Spedizione: calcolata in locale PER FORNITORE col peso (tariffe reali FM calibrate, Italia, LORDI IVA incl.):
  #   0-2kg 7,32€ / 2-10kg 10,98€ / 10-25kg 13,42€ / >25kg pallet 61€.
  # SHIP_WEELKO_EUR=20          # forfait spedizione prodotti senza peso (Weelko), finché non arrivano le tariffe reali
  # SHIPPING_FLAT_EUR=0         # se >0, forza un forfait unico su TUTTO l'ordine (bypassa il calcolo per peso)
  RESEND_API_KEY=re_xxx            # opzionale (email). Senza, l'ordine si registra lo stesso.
  # SHOP_FROM="FM Design <ordini@tuodominio.it>"  # opzionale: mittente VERIFICATO su Resend
  #   per le email AI CLIENTI (es. avviso spedizioni multiple). Senza, le email ai clienti
  #   sono disattivate (onboarding@resend.dev invia solo al titolare).
# ActiveShop: NON impostare SUBMIT_AUTO (resta spento). Le creds servono solo quando andremo live:
#   ACTIVESHOP_USER / ACTIVESHOP_PASS  → lasciare NON impostate per ora.

# 4. Deploy funzioni
supabase functions deploy create-checkout
supabase functions deploy stripe-webhook
```

`STRIPE_WEBHOOK_SECRET` si ottiene creando l'endpoint webhook su Stripe:
Dashboard Stripe (Test) → Developers → Webhooks → *Add endpoint*
- URL: `https://ooitmnhacdotfhoaxuni.supabase.co/functions/v1/stripe-webhook`
- Evento: `checkout.session.completed`
- Copia il *Signing secret* (`whsec_...`) e mettilo nei secret (passo 3), poi ri-deploya il webhook.

## Test end-to-end (carta di prova)
1. Apri lo shop, aggiungi un prodotto, vai al checkout, compila e "Vai al pagamento".
2. Su Stripe usa la carta test `4242 4242 4242 4242`, data futura, CVC qualsiasi.
3. Dopo il pagamento: ordine `paid` in tabella `orders`, email all'ADMIN_EMAIL, XML EasyFatt in `orders.notes`.
4. ActiveShop: **nessun** ordine inviato (corretto, è spento).

## Andare live (solo con OK esplicito)
- Stripe: chiavi `sk_live_...` + nuovo webhook live.
- `ACTIVESHOP_USER`/`ACTIVESHOP_PASS` + `SUBMIT_AUTO=true` per l'inoltro automatico al fornitore.
- Verifica fiscale (IVA, fattura elettronica / corrispettivi via EasyFatt) prima dell'apertura.

## Deploy SENZA terminale (dalla Dashboard)
Se non usi la CLI, in `supabase/bundled/` ci sono le due funzioni in versione
**single-file** (tutto incorporato). Dalla Dashboard: Edge Functions → crea
`create-checkout` e `stripe-webhook`, incolla il rispettivo file `*.single.ts`,
disattiva "Verify JWT", Deploy. I secret si impostano da Project Settings → Edge Functions.
