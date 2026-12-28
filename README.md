# S Domino's Ordering

Real-time **Domino's India** ordering, location/pincode & coordinate resolver, automatic menu/price/image syncing, Wallet UPI QR deposits, Profile Bulk Orders, support chat with image uploads, and Admin Command Center — **with zero mock data**.

## How It Connects to Domino's India (Real-Time)
- **Official MCP Endpoint:** `https://genai-prod-ext.dominos.co.in/order-mcp/mcp` (all 16 tools: `manage-auth-otp`, `refresh-auth-token`, `resolve-delivery-store`, `browse-menu`, `get-combos`, `get-bestsellers`, `get-saved-addresses`, `get-applicable-promos`, `initialize-shopping-cart`, `place-order`, `order-status`, `track-live-order`, wallet/loyalty tools).
- **Live Location & 6-Digit Pincode Resolver:** Real-time lookup via **India Post Pincode API**, **OpenStreetMap Nominatim**, and **Open-Meteo India Geocoding**, feeding exact `(latitude, longitude)` directly into Domino's `resolve-delivery-store`.
- **Performance & High Load:** Keep-alive connection pooling (`32` sockets for both direct & proxied traffic), in-flight request coalescing for concurrent menu fetches, adaptive burst rate scaling during heavy order batches, per-session locks, and automatic idle-session closing every `60s`.

## Running Directly in India (No Proxy Needed — Fastest Speed)
If you run this app on a machine or VPS with an **Indian IP address**, Domino's responds directly with no proxy needed:

```bash
npm install
npm start
# In a second terminal on your Indian machine:
npm run test:live
```

Open `http://localhost:8080`, sign in with your admin email (`parthgulyani7960@gmail.com` or set `ADMIN_EMAILS`), then:
1. **Admin → Proxy & MCP Lab:** Click **Test Live MCP** (leave Proxy disabled for direct Indian speed).
2. **Admin → Sessions & Live OTP:** Enter your 10-digit Indian Domino's mobile number → **Send Real SMS OTP** → enter the real 6-digit SMS code across the 6 boxes → **Verify & Save Session**.
3. **Admin → Wallet & QR:** Set your real Merchant **UPI ID** & **Payee Name**.
4. **Order Tab:** Enter any Indian 6-digit pincode, landmark, or tap **Use current GPS location** — real coordinates resolve immediately and sync the live Domino's store, menu items, pricing, availability, and captured images (`/catalog-images/`).

## Running Outside India (Proxy Required)
Domino's CloudFront returns **HTTP `403`** to non-Indian IPs. To connect from a server outside India:
1. Open **Admin → Proxy & MCP Lab**.
2. Paste your authorized **Indian HTTP/HTTPS proxy URL** (`http://user:pass@host:port`), check **Enable Proxy**, and click **Save Settings**.
3. Click **Test Live MCP** (or run `npm run test:live`), then verify your Domino's sessions via SMS OTP.

## Environment Variables (Optional)
- `PORT` (default `8080`)
- `ADMIN_EMAILS` (comma-separated admin Google emails)
- `DOMINOS_MCP_URL` (default `https://genai-prod-ext.dominos.co.in/order-mcp/mcp`)
- `DOMINOS_PROXY_URL` (optional Indian HTTP/HTTPS proxy)
- `MERCHANT_UPI_ID` / `MERCHANT_UPI_NAME`
- `SESSION_SECRET` (random if unset)
