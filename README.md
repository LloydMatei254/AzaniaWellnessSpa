# Azania Wellness Spa

A responsive spa website with a Node.js appointment API and password-protected management panel. It uses only Node.js built-ins; no package installation is needed.

## Run locally

Requires Node.js 20 or later.

```powershell
$env:ADMIN_PASSWORD = "use-a-unique-secret-with-at-least-16-characters"
node server.js
```

Visit `http://localhost:3000` for the cinematic welcome/onboarding, then choose the sign-up or log-in preview before entering the spa website. Client accounts are visual previews only and are not connected to authentication; visitors can always continue as guests. The marketing home is available at `/website`, with separate **Our story**, **Treatments**, **The space**, **Offers**, **Find us**, and **Book a visit** pages. To use the npm scripts, run `npm start` and `npm test`.

The management panel is at the bottom of the website under **Management**. Sign in with `ADMIN_PASSWORD` to manage treatment details, prices and images; promotions; gallery images; contact and social links; opening hours; and appointment bookings. Site changes and bookings are written to `data/site.json` and `data/bookings.json`. Back up this folder regularly.

## Email and booking confirmations

Appointments are saved on the server and confirmed on screen with a booking reference. For email confirmations, configure `RESEND_API_KEY` and `FROM_EMAIL` as server environment variables. The sender address must be verified with Resend. If email delivery is not configured or fails, the page says so explicitly; the appointment is still saved and visible in Management.

## Deploy on Render

GitHub Pages only serves static files and cannot run this site's booking API or management panel. It also serves this project under a repository subpath, while the app's asset and route URLs expect a domain root. Deploy the Node.js app on a Node host instead.

The included `render.yaml` configures a Render web service and a persistent disk mounted at `/var/data`. In Render, create a Blueprint from this repository and set a unique `ADMIN_PASSWORD` of at least 16 characters. `RESEND_API_KEY` and `FROM_EMAIL` are optional; add them only if email confirmations are needed. Render's service and persistent disk may incur recurring charges, so review the current pricing before creating the service.

The server copies the initial `data/site.json` into the persistent disk on first start. Ongoing content edits and bookings are then stored there and survive redeploys.

## Before launch

- Replace all example treatment prices and confirm the service descriptions and treatment photos.
- Replace the sample Unsplash photography with spa-owned or appropriately licensed images before launch.
- Add the spa's real phone and WhatsApp numbers, social profile URLs, and opening hours in Management.
- Confirm the booking schedule and ensure staff can monitor and respond to new appointments.
- Set a unique `ADMIN_PASSWORD` (at least 16 characters) and keep it only in the hosting provider's secret settings.
- Deploy behind HTTPS on a Node.js host with persistent storage. The booking and content files must remain writable and durable between deployments; ephemeral/serverless filesystems are unsuitable without a persistent database or volume.
- Set `NODE_ENV=production` behind correctly configured HTTPS, keep Node.js and the host patched, back up booking data, and restrict server/data-file access to trusted staff.
- Provide and publish a privacy notice and booking/cancellation policy. Only collect client details needed to manage appointments.
- Add the final domain to the host configuration and update its search-engine and social sharing metadata if the chosen domain differs.

The included Google Maps embed points to the supplied address, 97 Mimosa, Runda. Online payments, SMS reminders, calendar synchronization, and email-provider charges are not included. Booking data is stored locally by the Node.js server; it is not sent to an external booking service.
