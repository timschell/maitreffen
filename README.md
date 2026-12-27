# Maitreffen Zimmerbuchung 🌲

Interaktive Zimmerbelegung für das Maitreffen der Brettspielfamilie im Evangelischen Freizeitheim Halbe.

## Features

- 📱 Mobile-optimiert (Touch-freundlich)
- 🏠 Card-basiertes Zimmer-Layout
- 💾 Echtzeit-Buchungssystem mit PostgreSQL
- 🎨 Responsive Design für alle Geräte

## Zimmerübersicht

### Erdgeschoss (mit eigenem Bad)

| Zimmer | Betten | Besonderheit |
|--------|--------|--------------|
| Zi 1 | 3 | Eigenes Bad |
| Zi 2 | 2 | Eigenes Bad, ♿ Barrierefrei |
| Zi 3 | 2 | Eigenes Bad |

### Obergeschoss (Gemeinschaftsbäder)

| Zimmer | Betten |
|--------|--------|
| Zi 4 | 3 |
| Zi 5 | 4 |
| Zi 6 | 3 |
| Zi 7 | 3 |
| Zi 8 | 2 |
| Zi 9 | 3 |

**Gesamt: 25 Betten** (7 EG + 18 OG)

## Deployment mit Dokploy

1. Git Repository pushen
2. In Dokploy als "Application" hinzufügen (Dockerfile)
3. Environment Variables setzen (ohne sie startet die App nicht):
   - `DATABASE_URL` – interne Verbindungs-URL der Datenbank
   - `ADMIN_PASSWORD` – Notfall-Passwort für `/admin.html`
4. Domain: `maitreffen.brettspielfamilie.de`
5. Port: `3000`
6. Kein Auto-Deploy: nach jedem Push auf `main` in Dokploy von Hand auf „Deploy“ klicken

## Lokale Entwicklung

```bash
npm install
DATABASE_URL="postgresql://BENUTZER:PASSWORT@localhost:5432/DATENBANK" ADMIN_PASSWORD="frei-waehlbar" npm start
```

## Haus-Info

📍 **Evangelisches Freizeitheim Halbe**  
Kirchstraße 7, 15757 Halbe  
🌐 [www.freizeitheim-halbe.de](https://www.freizeitheim-halbe.de)
