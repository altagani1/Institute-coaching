# Login kyu nahi ho raha (asli wajah)

Is project me koi signup nahi hai. Login ke liye database me user pehle se hona chahiye, aur wo sirf **seed** se banta hai.
Aapki env me `SEED_SUPER_ADMIN_PASSWORD` tha hi nahi, isliye seed chala nahi, DB khali hai, aur har login "invalid credentials" deta hai.
Dusri wajah: env file ka naam `env (1).txt` tha. Next.js sirf `.env` padhta hai.

## Steps (Codespace / local terminal, `Institute/` folder me)
1. `.env.example` ko copy karke `.env` banao aur apni values bharo (sab secrets NAYE banao, neeche dekho).
2. `SEED_SUPER_ADMIN_PASSWORD` bhi `.env` me daalo (strong password).
3. `npm ci`
4. `npx prisma migrate deploy`   (Supabase me saari tables + RLS banata hai)
5. `SEED_TARGET=system npm run db:seed`   (sirf super admin banata hai, demo data nahi)
6. `npm run dev` aur login karo:  Email `altaganiofficial@gmail.com`, Password = jo `SEED_SUPER_ADMIN_PASSWORD` me daala.
   Pehli baar password badalne ko bolega (normal hai).
7. Platform console se apna institute + admin/teacher/receptionist accounts banao.

Demo data chahiye to `npm run db:seed` (bina SEED_TARGET): admin@example.test / Demo!Pass123.

## Codespaces me dhyan rakho
`AUTH_URL` aur `NEXT_PUBLIC_APP_URL` dono me wahi github.dev wala URL ho (port 3000 public karo). `https://your-app.example.com` wala placeholder mat chhodo.

## Vercel deploy
Env vars (SEED wala chhodke) Vercel me daalo, AUTH_URL = Vercel URL. Migrate/seed apne laptop/Codespace se chalao (DIRECT_URL se). Phir `supabase-cron.sql` run karo taaki push notifications aur fee jobs chalein.

## Secrets leak ho gaye
Aapne real DB password, service-role key, VAPID private key, AUTH_SECRET aur CRON_SECRET chat me paste kar diye. Inhe abhi badlo:
- Supabase: Project Settings -> Database -> Reset password; API keys me service key rotate karo
- `openssl rand -base64 32` se naya AUTH_SECRET aur CRON_SECRET
- `npx web-push generate-vapid-keys` se nayi VAPID jodi (purani push subscriptions dobara banengi)
- `.env` kabhi GitHub pe commit mat karo
