# Gallery of Arts

## Run locally

1. Install Node.js 22 and npm.
2. Install dependencies and create `.env.local` in the project root:

   ```sh
   npm ci
   ```

3. Set `MONGODB_URI` to your MongoDB connection string and add your Razorpay test credentials. Set `AUTH_SECRET` to a random value of at least 32 characters. On macOS or Linux, you can generate one with:

   ```sh
   openssl rand -base64 32
   ```

4. Start the development server:

   ```sh
   npm run dev
   ```

   Open [http://localhost:3000](http://localhost:3000).

## UPI payments

Checkout uses Razorpay Checkout for UPI and verifies the payment on the server before marking an order paid. Start with Razorpay test-mode credentials and test UPI details from the Razorpay dashboard. Before accepting real payments, switch to live credentials and confirm UPI is enabled for your Razorpay account.

For payment confirmation when the customer closes the checkout before returning to the site, configure a Razorpay webhook:

- URL: `https://YOUR_DOMAIN/api/payments/razorpay/webhook`
- Event: `payment.captured`
- Secret: set the same webhook secret in `RAZORPAY_WEBHOOK_SECRET`

Keep all Razorpay secrets private. Never use a `NEXT_PUBLIC_` prefix for the secret or webhook secret.

## Order email notifications

Paid store orders send a confirmation to the customer and a notification to the shop. Custom-order requests send a receipt to the customer and a request notification to the shop. Email is sent directly through Gmail SMTP; Resend is not required. Configure these server-side environment variables in `.env.local` for local development and in Netlify for the production deploy:

- `GMAIL_SMTP_USER`: the Gmail account to send from.
- `GMAIL_APP_PASSWORD`: a Google App Password for that account (not the normal Gmail password).
- `ORDER_NOTIFICATION_EMAIL`: shop inbox that receives order notifications.

Enable 2-Step Verification on the Google account, then create an App Password in its Google Account security settings. Add the values under **Site configuration → Environment variables** in Netlify and redeploy. Keep the App Password private and do not use a `NEXT_PUBLIC_` prefix. Gmail may enforce sending limits; SMTP does not provide Resend's idempotency protection, so provider retries can occasionally deliver a duplicate notification.

Customers can check out as guests. Guest order confirmations include a signed tracking link sent to the checkout email; keep `AUTH_SECRET` stable so existing links continue to work, and set `NEXT_PUBLIC_SITE_URL` to the deployed HTTPS URL.

Checkout verifies Indian PIN codes against India Post postal records. This confirms that a PIN exists; courier delivery availability is checked separately when live Shiprocket rates are enabled.

## Shiprocket delivery

Shiprocket integration is off by default, so the existing shipping charges continue to work until the Shiprocket account and pickup location are ready. Before enabling live checkout rates:

1. Create a Shiprocket account, add and verify the pickup location, and create an API user in the Shiprocket dashboard.
2. In Admin → Products, enter the packed weight (kg) and length, width, and height (cm) for each product. Live rates cannot be requested for a cart containing products without all four measurements.
3. Add these server-side environment variables in `.env.local` and Netlify:
   - `SHIPROCKET_API_EMAIL` and `SHIPROCKET_API_PASSWORD` for the API user.
   - `SHIPROCKET_PICKUP_LOCATION` with the exact pickup-location name shown by Shiprocket.
   - `SHIPROCKET_PICKUP_PIN` with the pickup PIN code.
   - `SHIPROCKET_WEBHOOK_SECRET` with a private, random secret for delivery status notifications.
   - `SHIPROCKET_ENABLED=true` to turn on live courier rates and shipment booking.
4. Configure Shiprocket's tracking webhook to call `https://YOUR_DOMAIN/api/fulfillment-events` and send the same secret in its `x-api-key` header. Keep the callback path free of Shiprocket-specific terms as required by Shiprocket's webhook setup.
5. Redeploy after setting environment variables. Checkout will show live courier choices; only paid orders can be booked by an admin. Customer order pages show the assigned AWB and tracking status received from Shiprocket.

Products in one order are quoted as one parcel: weights are added, the largest length and width are used, and individual heights are stacked. Until `SHIPROCKET_ENABLED=true`, checkout continues using the current standard/free-shipping settings. Keep Shiprocket credentials and webhook secrets private; do not use a `NEXT_PUBLIC_` prefix.

## Deploy to Netlify

1. Push this repository to GitHub and import it in Netlify.
2. Netlify uses `netlify.toml` to build the Next.js app. The build command is `npm run build`; the config uses Node.js 22 and the Next.js Netlify plugin.
3. In **Site configuration → Environment variables**, add the production values for:
   - `MONGODB_URI` and, optionally, `MONGODB_DB`
   - `AUTH_SECRET` (at least 32 characters)
   - `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`
   - `GMAIL_SMTP_USER`, `GMAIL_APP_PASSWORD`, and `ORDER_NOTIFICATION_EMAIL`
   - Shiprocket variables above, only after the Shiprocket account and pickup location are ready
   - `NEXT_PUBLIC_SITE_URL` (your deployed HTTPS URL)
   - Any other `NEXT_PUBLIC_*` and Cloudinary variables used by the features you enable
4. Configure MongoDB Atlas **Network Access** for the server making the database connection:
   - In production, the connection comes from Netlify Functions, not visitors' devices. If your Netlify plan provides static outbound IPs, allow those IPs in Atlas.
   - If Netlify outbound IPs are not fixed on your plan, Atlas cannot restrict access to a changing list of Netlify IPs. The alternative is an Atlas access-list entry of `0.0.0.0/0`; this allows network connections from anywhere, so use a strong database password, a least-privilege database user, and keep `MONGODB_URI` only in server-side environment variables.
   - For local development, allow your development machine's current public IP separately. Customers should never need to be added to the Atlas access list.
   Then trigger a deploy.
5. After the site is live, create the Razorpay webhook above using your deployed domain and add its secret to Netlify. Redeploy after changing environment variables.

Unpaid store orders reserve stock for 24 hours. A Netlify scheduled function releases the stock every five minutes after the reservation expires; scheduled functions run on published Netlify deploys, not with `npm run dev`. Keep `MONGODB_URI` configured for the function. The `payment.captured` webhook also lets the server refund a payment that arrives after its reservation has expired.

Use test credentials while testing and live Razorpay credentials only for production payments.
