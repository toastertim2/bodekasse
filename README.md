# Områdets Bødekasse

En lille webapp til arbejdspladsens bødekasse. Den åbnes i browseren på telefonen og kan lægges på hjemmeskærmen som en app.

- Alle kan foreslå bøder fra en fast bødeliste, med antal, beløb og begrundelse.
- Bøderådet godkender eller afviser forslag. Én godkendelse er nok.
- Man betaler til MobilePay Box, og kassereren bekræfter, når pengene er kommet.
- Guiden "Sådan virker appen" (`#guide`) forklarer alt, en almindelig bruger kan. Den skal rettes, når en funktion eller en knap ændres.
- Alle kan se alle bøder med status (afventer, godkendt, betalt) og alles saldo.
- Administratoren styrer brugere, roller, områder, bødelisten og MobilePay-oplysninger.

## Sådan hænger det sammen

| Del | Hvor | Hvad |
| --- | --- | --- |
| Appen | `app/` | Almindelig HTML, CSS og JavaScript uden byggetrin. Lægges på GitHub Pages af `.github/workflows/pages.yml`. |
| Database og login | Supabase (EU) | Postgres med e-mail og kode. Skemaet ligger i `supabase/migrations/001_bodekasse.sql`. |
| Hold vågen | `.github/workflows/hold-vaagen.yml` | Kalder databasen hver 3. dag, så Supabase ikke sætter den på pause. |

Al data ligger i skemaet `bk`, som ikke kan læses direkte udefra. Appen kalder kun funktionerne i `public`, og hver funktion tjekker selv, hvem der spørger, og hvad personen må. Nøglen i `app/config.js` er den offentlige "publishable" nøgle, så den må gerne ligge her.

Den rigtige bødeliste og områderne (`supabase/migrations/002_boedeliste.sql`) er holdt uden for repoet. De ligger i databasen, og admin retter dem i appen.

## Første gang

1. Slå "Confirm email" fra i Supabase under Authentication > Sign In / Providers > Email. Supabase kan ikke sende mails til almindelige brugere uden egen mailserver.
2. Den første, der opretter sig, bliver administrator. Invitationskoden står i appen under Styring > Indstillinger, når man er logget ind som admin.
3. Indtast MobilePay Box-nummer og evt. link under Styring > Indstillinger.
4. Vælg bøderåd og kasserer under Styring > Brugere.
5. Del invitationslinket fra Styring > Brugere med kollegerne.

Uden for sæsonen slår admin sæsonpausen til under Styring > Indstillinger. Så kommer der ingen automatiske bøder eller beskeder, før sæsonen startes igen.

Glemmer nogen sin kode, laver admin en midlertidig kode til dem under Styring > Brugere. De skal vælge en ny kode, næste gang de logger ind.

## Test

Testene kører mod en lokal Postgres med en lille efterligning af Supabase.

```sh
npm install
npm run test:db    # regler i databasen
npm run test:e2e   # hele appen i en telefon-browser med flere brugere
```
