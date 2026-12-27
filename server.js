const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
const cookieParser = require('cookie-parser');

// Zugangsdaten kommen ausschließlich aus der Umgebung (Dokploy) – keine Standardwerte im Code.
const missingEnv = ['DATABASE_URL', 'ADMIN_PASSWORD'].filter((name) => !process.env[name]);
if (missingEnv.length > 0) {
  console.error(`❌ Start abgebrochen: Umgebungsvariable fehlt: ${missingEnv.join(', ')} (in Dokploy unter „Environment“ setzen).`);
  process.exit(1);
}

// BGG API Token (Non-Commercial License)
const BGG_API_TOKEN = process.env.BGG_API_TOKEN || '';

// Einfacher In-Memory Cache für BGG Requests (1 Stunde)
const bggCache = new Map();
const BGG_CACHE_TTL = 60 * 60 * 1000; // 1 Stunde

const getCachedOrFetch = async (url) => {
  const cached = bggCache.get(url);
  if (cached && Date.now() - cached.timestamp < BGG_CACHE_TTL) {
    console.log('BGG Cache Hit:', url);
    return cached.data;
  }
  
  console.log('BGG Fetching:', url);
  const headers = {};
  if (BGG_API_TOKEN) {
    headers['Authorization'] = `Bearer ${BGG_API_TOKEN}`;
  }
  
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`BGG API Error: ${response.status}`);
  }
  
  const data = await response.text();
  bggCache.set(url, { data, timestamp: Date.now() });
  
  // Cache aufräumen (max 500 Einträge)
  if (bggCache.size > 500) {
    const oldestKey = bggCache.keys().next().value;
    bggCache.delete(oldestKey);
  }
  
  return data;
};

const app = express();
const PORT = process.env.PORT || 3000;

// PostgreSQL Connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(cookieParser()); // Cookie-Parser Middleware
// index: false => index.html wird NICHT automatisch von static ausgeliefert,
// damit der Catch-all-Handler unten die Meta-Tags pro Event einsetzen kann.
app.use(express.static('public', { index: false }));

// Event-Erkennung Middleware (erkennt Event anhand Subdomain)
app.use(async (req, res, next) => {
  // Skip für statische Dateien und Admin-Routes
  if (req.path.startsWith('/api/admin') || !req.path.startsWith('/api/')) {
    return next();
  }
  
  try {
    const host = req.hostname || req.headers.host || '';
    const subdomain = host.split('.')[0];
    
    // Versuche Event anhand Subdomain zu finden
    let event = null;
    if (subdomain && subdomain !== 'www' && subdomain !== 'localhost') {
      const result = await pool.query(
        'SELECT * FROM events WHERE slug = $1',
        [subdomain]
      );
      if (result.rows.length > 0) {
        event = result.rows[0];
      }
    }
    
    // Fallback: Aktives Event laden
    if (!event) {
      const result = await pool.query(
        'SELECT * FROM events WHERE is_active = true LIMIT 1'
      );
      if (result.rows.length > 0) {
        event = result.rows[0];
      }
    }
    
    req.event = event;
    req.eventId = event?.id || null;
    next();
  } catch (err) {
    console.error('Event-Middleware Fehler:', err.message);
    next();
  }
});

// Datenbank initialisieren
async function initDB() {
  const client = await pool.connect();
  try {
    // ==================== MULTI-EVENT SYSTEM ====================
    
    // Events-Tabelle (persistent)
    await client.query(`
      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(50) UNIQUE NOT NULL,
        name VARCHAR(200) NOT NULL,
        description TEXT DEFAULT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        location_name VARCHAR(200) DEFAULT NULL,
        location_address TEXT DEFAULT NULL,
        location_url VARCHAR(500) DEFAULT NULL,
        check_in_time TIME DEFAULT '15:00',
        check_out_time TIME DEFAULT '11:00',
        is_active BOOLEAN DEFAULT FALSE,
        is_booking_open BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Migration: Standard-Ankunftsbahnhof/-ort pro Event (für Zug-Matching, dynamisch statt hardcoded "Halbe")
    await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS arrival_station VARCHAR(200) DEFAULT NULL`);
    // Strukturierte Bahnhof-Liste pro Event: [{ name, duration, recommended }]
    await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS arrival_stations JSONB DEFAULT '[]'::jsonb`);
    // Ob bei Öffis-Anreise grundsätzlich eine Abholung nötig ist (Haken wird dann vorausgewählt)
    await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS pickup_required BOOLEAN DEFAULT FALSE`);
    // Freitext für die Box "Über das Haus" (Bettwäsche, Hausregeln, Telefon …), pro Event pflegbar
    await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS house_info TEXT DEFAULT NULL`);

    // Zimmer pro Event (konfigurierbar statt hardcoded)
    await client.query(`
      CREATE TABLE IF NOT EXISTS event_rooms (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        room_name VARCHAR(100) NOT NULL,
        floor VARCHAR(50) DEFAULT NULL,
        beds_count INTEGER NOT NULL DEFAULT 1,
        has_private_bath BOOLEAN DEFAULT FALSE,
        is_accessible BOOLEAN DEFAULT FALSE,
        notes TEXT DEFAULT NULL,
        sort_order INTEGER DEFAULT 0
      )
    `);

    // Nutzer-Tabelle (persistent über Events hinweg)
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        pin_hash VARCHAR(64) DEFAULT NULL,
        is_admin BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_login TIMESTAMP DEFAULT NULL
      )
    `);

    // Buchungen-Tabelle (mit event_id für Multi-Event Support)
    await client.query(`
      CREATE TABLE IF NOT EXISTS bookings (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        bed_id VARCHAR(100) NOT NULL,
        name VARCHAR(100) NOT NULL,
        booked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        status VARCHAR(20) DEFAULT 'booked',
        blocked_by VARCHAR(100) DEFAULT NULL,
        arrival_date DATE DEFAULT NULL,
        departure_date DATE DEFAULT NULL,
        transport VARCHAR(20) DEFAULT NULL,
        needs_pickup BOOLEAN DEFAULT FALSE,
        can_offer_ride BOOLEAN DEFAULT FALSE,
        seats_available INTEGER DEFAULT 0,
        departure_city VARCHAR(100) DEFAULT NULL,
        UNIQUE(event_id, bed_id)
      )
    `);
    
    // Migration: Spalten hinzufügen falls nicht vorhanden (für bestehende DBs)
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS event_id INTEGER REFERENCES events(id) ON DELETE CASCADE`);
    
    // Unique Constraint anpassen: von (bed_id) zu (event_id, bed_id)
    // Erst alte Constraint entfernen (falls vorhanden), dann neue hinzufügen
    try {
      await client.query(`ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_bed_id_key`);
    } catch (e) { /* Constraint existiert nicht, ignorieren */ }
    
    // Neue Constraint nur hinzufügen wenn sie nicht existiert
    try {
      await client.query(`ALTER TABLE bookings ADD CONSTRAINT bookings_event_bed_unique UNIQUE (event_id, bed_id)`);
    } catch (e) { /* Constraint existiert bereits, ignorieren */ }
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'booked'`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS blocked_by VARCHAR(100) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS arrival_date DATE DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS departure_date DATE DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS transport VARCHAR(20) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS needs_pickup BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS can_offer_ride BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seats_available INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS departure_city VARCHAR(100) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS train_station VARCHAR(100) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS arrival_station VARCHAR(150) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS train_time TIME DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS train_number VARCHAR(50) DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS arrival_time TIME DEFAULT NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS departure_time TIME DEFAULT NULL`);
    // Account-Bindung: verknüpft eine (Freitext-)Buchung mit dem Better-Auth-Nutzer der neuen App.
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS user_id VARCHAR(100) DEFAULT NULL`);
    // Manuelle Zuordnung Buchung → verbindliche Anmeldung (ID aus der neuen App), z. B. für
    // Gäste ohne Account, die im Bett einen anderen Namen/Spitznamen verwenden. Nur Vorstand.
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS registration_id VARCHAR(100) DEFAULT NULL`);

    // Mitfahr-Anfragen: wer moechte bei welchem Angebot mitfahren.
    // Die freien Plaetze ergeben sich aus seats_available minus zugesagter Anfragen –
    // dadurch laesst sich eine Zusage jederzeit zuruecknehmen, ohne das Angebot zu verlieren.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ride_requests (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        offer_bed_id VARCHAR(100) NOT NULL,
        requester_bed_id VARCHAR(100) DEFAULT NULL,
        requester_name VARCHAR(100) NOT NULL,
        requester_user_id VARCHAR(100) DEFAULT NULL,
        message TEXT DEFAULT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        decided_at TIMESTAMP DEFAULT NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS ride_requests_event_idx ON ride_requests (event_id, offer_bed_id)`);

    // Spiele-Tabelle (mit event_id)
    await client.query(`
      CREATE TABLE IF NOT EXISTS games (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        game_name VARCHAR(200) NOT NULL,
        person_name VARCHAR(100) NOT NULL,
        type VARCHAR(20) NOT NULL DEFAULT 'bring',
        fulfilled_by VARCHAR(100) DEFAULT NULL,
        bgg_id INTEGER DEFAULT NULL,
        bgg_thumbnail VARCHAR(500) DEFAULT NULL,
        bgg_image VARCHAR(500) DEFAULT NULL,
        bgg_year INTEGER DEFAULT NULL,
        bgg_min_players INTEGER DEFAULT NULL,
        bgg_max_players INTEGER DEFAULT NULL,
        bgg_playtime VARCHAR(50) DEFAULT NULL,
        bgg_description TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Migration: Spalten zu games hinzufügen falls nicht vorhanden
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS event_id INTEGER REFERENCES events(id) ON DELETE CASCADE`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_id INTEGER DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_thumbnail VARCHAR(500) DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_image VARCHAR(500) DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_year INTEGER DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_min_players INTEGER DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_max_players INTEGER DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_playtime VARCHAR(50) DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_description TEXT DEFAULT NULL`);
    await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS bgg_min_age INTEGER DEFAULT NULL`);

    // "Ich spiel mit" - Interesse an Spielen bekunden
    await client.query(`
      CREATE TABLE IF NOT EXISTS game_interests (
        id SERIAL PRIMARY KEY,
        game_id INTEGER REFERENCES games(id) ON DELETE CASCADE,
        person_name VARCHAR(100) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(game_id, person_name)
      )
    `);

    // Warteliste-Tabelle (mit event_id)
    await client.query(`
      CREATE TABLE IF NOT EXISTS waitlist (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        comment VARCHAR(255) DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Migration: event_id zu waitlist hinzufügen
    await client.query(`ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS event_id INTEGER REFERENCES events(id) ON DELETE CASCADE`);

    // Persönliche Spielesammlungen (persistent über Events hinweg)
    await client.query(`
      CREATE TABLE IF NOT EXISTS game_collections (
        id SERIAL PRIMARY KEY,
        owner_name VARCHAR(100) NOT NULL,
        bgg_id INTEGER NOT NULL,
        game_name VARCHAR(200) NOT NULL,
        bgg_thumbnail VARCHAR(500) DEFAULT NULL,
        bgg_image VARCHAR(500) DEFAULT NULL,
        bgg_year INTEGER DEFAULT NULL,
        bgg_min_players INTEGER DEFAULT NULL,
        bgg_max_players INTEGER DEFAULT NULL,
        bgg_playtime VARCHAR(50) DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(owner_name, bgg_id)
      )
    `);

    // ==================== ESSENSPLANUNG ====================
    
    // Mahlzeiten pro Event (z.B. "Mittwoch Abend", "Donnerstag Mittag")
    await client.query(`
      CREATE TABLE IF NOT EXISTS meals (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        meal_date DATE NOT NULL,
        meal_time TIME NOT NULL,
        description TEXT DEFAULT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Gerichte pro Mahlzeit (z.B. "Chili con Carne", "Chili sin Carne")
    await client.query(`
      CREATE TABLE IF NOT EXISTS dishes (
        id SERIAL PRIMARY KEY,
        meal_id INTEGER REFERENCES meals(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        description TEXT DEFAULT NULL,
        diet_type VARCHAR(50) DEFAULT NULL,
        allergies VARCHAR(200) DEFAULT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Gerichte-Auswahl pro Person
    await client.query(`
      CREATE TABLE IF NOT EXISTS meal_selections (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        dish_id INTEGER REFERENCES dishes(id) ON DELETE CASCADE,
        person_name VARCHAR(100) NOT NULL,
        notes TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(dish_id, person_name)
      )
    `);
    
    // Migration: Kinderportion-Flag hinzufügen
    await client.query(`ALTER TABLE meal_selections ADD COLUMN IF NOT EXISTS is_child_portion BOOLEAN DEFAULT FALSE`);
    
    // ==================== MIGRATION: GRILL & FRÜHSTÜCK VEREINEN ====================
    // Füge meal_type zu meals hinzu
    await client.query(`ALTER TABLE meals ADD COLUMN IF NOT EXISTS meal_type VARCHAR(20) DEFAULT 'meal'`);
    
    // Erstelle meal_items Tabelle (für Grill & Frühstück)
    await client.query(`
      CREATE TABLE IF NOT EXISTS meal_items (
        id SERIAL PRIMARY KEY,
        meal_id INTEGER REFERENCES meals(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        item_type VARCHAR(100) DEFAULT NULL,
        unit VARCHAR(20) DEFAULT 'pieces',
        emoji VARCHAR(10) DEFAULT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Migration: emoji-Feld hinzufügen falls nicht vorhanden
    await client.query(`ALTER TABLE meal_items ADD COLUMN IF NOT EXISTS emoji VARCHAR(10) DEFAULT NULL`);
    
    // ==================== ITEM TEMPLATES (WIEDERVERWENDBARE LAYOUTS) ====================
    
    // Templates für Grill/Frühstück Items
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_templates (
        id SERIAL PRIMARY KEY,
        name VARCHAR(200) NOT NULL,
        description TEXT DEFAULT NULL,
        template_type VARCHAR(20) NOT NULL CHECK (template_type IN ('grill', 'breakfast')),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Items innerhalb eines Templates
    await client.query(`
      CREATE TABLE IF NOT EXISTS item_template_items (
        id SERIAL PRIMARY KEY,
        template_id INTEGER REFERENCES item_templates(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        item_type VARCHAR(100) DEFAULT NULL,
        unit VARCHAR(20) DEFAULT 'pieces',
        emoji VARCHAR(10) DEFAULT NULL,
        sort_order INTEGER DEFAULT 0
      )
    `);
    
    // Standard-Templates erstellen (nur beim ersten Start)
    const templateCheck = await client.query('SELECT COUNT(*) as count FROM item_templates');
    if (parseInt(templateCheck.rows[0].count) === 0) {
      console.log('🎉 Erstelle Standard-Templates...');
      
      // Grill-Standard Template
      const grillTemplate = await client.query(
        `INSERT INTO item_templates (name, description, template_type)
         VALUES ($1, $2, $3) RETURNING *`,
        ['Grill-Standard', 'Standard-Layout für Grill-Events', 'grill']
      );
      const grillId = grillTemplate.rows[0].id;
      
      const grillItems = [
        { name: 'Nürnberger Würstchen', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 1 },
        { name: 'Thüringer Würstchen Grob', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 2 },
        { name: 'Thüringer Würstchen Fein', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 3 },
        { name: 'Schweinenackensteak', item_type: 'Fleisch', unit: 'pieces', emoji: '🥩', sort_order: 4 },
        { name: 'Hähnchenbrust', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 5 },
        { name: 'Grillfackel', item_type: 'Fleisch', unit: 'pieces', emoji: '🔥', sort_order: 6 },
        { name: 'Hähnchenflügel', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 7 },
        { name: 'Hähnchenkeule', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 8 },
        { name: 'Grillkäse', item_type: 'Vegetarisch', unit: 'pieces', emoji: '🧀', sort_order: 9 },
        { name: 'Würstchen vegan', item_type: 'Vegan', unit: 'pieces', emoji: '🌭', sort_order: 10 },
        { name: 'Grillgemüse', item_type: 'Gemüse', unit: 'kg', emoji: '🌽', sort_order: 11 },
        { name: 'Nudelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🍝', sort_order: 12 },
        { name: 'Kartoffelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🥔', sort_order: 13 },
        { name: 'Baguette Knoblauch', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 14 },
        { name: 'Baguette Kräuter', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 15 },
        { name: 'Ketchup', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 16 },
        { name: 'Senf', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 17 },
        { name: 'Grillkohle', item_type: 'Sonstiges', unit: 'kg', emoji: '🪵', sort_order: 18 },
        { name: 'Grillanzünder', item_type: 'Sonstiges', unit: 'pieces', emoji: '🔥', sort_order: 19 }
      ];
      
      for (const item of grillItems) {
        await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [grillId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
        );
      }
      
      // Frühstück-Standard Template
      const breakfastTemplate = await client.query(
        `INSERT INTO item_templates (name, description, template_type)
         VALUES ($1, $2, $3) RETURNING *`,
        ['Frühstück-Standard', 'Standard-Layout für Frühstück', 'breakfast']
      );
      const breakfastId = breakfastTemplate.rows[0].id;
      
      const breakfastItems = [
        { name: 'Brötchen', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 1 },
        { name: 'Brötchen Mehrkorn', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 2 },
        { name: 'Wurst Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 3 },
        { name: 'Wurst Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 4 },
        { name: 'Käse Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 5 },
        { name: 'Käse Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 6 },
        { name: 'Müsli', item_type: 'Sonstiges', unit: 'g', emoji: '🥣', sort_order: 7 },
        { name: 'Yoghurt', item_type: 'Sonstiges', unit: 'g', emoji: '🥛', sort_order: 8 },
        { name: 'Milch', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 9 },
        { name: 'Haferdrink', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 10 },
        { name: 'Nutella', item_type: 'Aufstriche', unit: 'g', emoji: '🍫', sort_order: 11 },
        { name: 'Hummus', item_type: 'Aufstriche', unit: 'g', emoji: '🫘', sort_order: 12 },
        { name: 'Vegiaufstrich', item_type: 'Aufstriche', unit: 'g', emoji: '🥬', sort_order: 13 },
        { name: 'Rührei ala Tim ohne Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 14 },
        { name: 'Rührei ala Tim mit Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 15 },
        { name: 'Marmelade Erdbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🍓', sort_order: 16 },
        { name: 'Marmelade Aprikose', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 17 },
        { name: 'Marmelade Pfirsich', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 18 },
        { name: 'Marmelade Himbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🫐', sort_order: 19 },
        { name: 'Kaffee', item_type: 'Getränke', unit: 'l', emoji: '☕', sort_order: 20 },
        { name: 'Tee', item_type: 'Getränke', unit: 'l', emoji: '🍵', sort_order: 21 },
        { name: 'Orangensaft', item_type: 'Getränke', unit: 'l', emoji: '🧃', sort_order: 22 },
        { name: 'Sonstiges', item_type: 'Sonstiges', unit: 'pieces', emoji: '📦', sort_order: 23 }
      ];
      
      for (const item of breakfastItems) {
        await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [breakfastId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
        );
      }
      
      console.log('✅ Standard-Templates erstellt!');
    }
    
    // ==================== MIGRATION: DEUTSCHE TEMPLATES ====================
    // Prüfe ob alte Templates existieren (erkennbar an englischen item_type wie 'meat', 'bread')
    const oldTemplateCheck = await client.query(`
      SELECT COUNT(*) as count FROM item_template_items 
      WHERE item_type IN ('meat', 'bread', 'spread', 'topping', 'vegetables', 'dairy', 'drinks', 'other', 'sides', 'sauce', 'supplies', 'vegetarian')
    `);
    
    if (parseInt(oldTemplateCheck.rows[0].count) > 0) {
      console.log('🔄 Alte Templates gefunden, ersetze mit deutschen Templates...');
      
      // Lösche alle alten Templates
      await client.query('DELETE FROM item_templates');
      
      // Grill-Standard Template (NEU)
      const grillTemplate = await client.query(
        `INSERT INTO item_templates (name, description, template_type)
         VALUES ($1, $2, $3) RETURNING *`,
        ['Grill-Standard', 'Standard-Layout für Grill-Events', 'grill']
      );
      const grillId = grillTemplate.rows[0].id;
      
      const grillItems = [
        { name: 'Nürnberger Würstchen', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 1 },
        { name: 'Thüringer Würstchen Grob', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 2 },
        { name: 'Thüringer Würstchen Fein', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 3 },
        { name: 'Schweinenackensteak', item_type: 'Fleisch', unit: 'pieces', emoji: '🥩', sort_order: 4 },
        { name: 'Hähnchenbrust', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 5 },
        { name: 'Grillfackel', item_type: 'Fleisch', unit: 'pieces', emoji: '🔥', sort_order: 6 },
        { name: 'Hähnchenflügel', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 7 },
        { name: 'Hähnchenkeule', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 8 },
        { name: 'Grillkäse', item_type: 'Vegetarisch', unit: 'pieces', emoji: '🧀', sort_order: 9 },
        { name: 'Würstchen vegan', item_type: 'Vegan', unit: 'pieces', emoji: '🌭', sort_order: 10 },
        { name: 'Grillgemüse', item_type: 'Gemüse', unit: 'kg', emoji: '🌽', sort_order: 11 },
        { name: 'Nudelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🍝', sort_order: 12 },
        { name: 'Kartoffelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🥔', sort_order: 13 },
        { name: 'Baguette Knoblauch', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 14 },
        { name: 'Baguette Kräuter', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 15 },
        { name: 'Ketchup', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 16 },
        { name: 'Senf', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 17 },
        { name: 'Grillkohle', item_type: 'Sonstiges', unit: 'kg', emoji: '🪵', sort_order: 18 },
        { name: 'Grillanzünder', item_type: 'Sonstiges', unit: 'pieces', emoji: '🔥', sort_order: 19 }
      ];
      
      for (const item of grillItems) {
        await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [grillId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
        );
      }
      
      // Frühstück-Standard Template (NEU)
      const breakfastTemplate = await client.query(
        `INSERT INTO item_templates (name, description, template_type)
         VALUES ($1, $2, $3) RETURNING *`,
        ['Frühstück-Standard', 'Standard-Layout für Frühstück', 'breakfast']
      );
      const breakfastId = breakfastTemplate.rows[0].id;
      
      const breakfastItems = [
        { name: 'Brötchen', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 1 },
        { name: 'Brötchen Mehrkorn', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 2 },
        { name: 'Wurst Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 3 },
        { name: 'Wurst Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 4 },
        { name: 'Käse Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 5 },
        { name: 'Käse Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 6 },
        { name: 'Müsli', item_type: 'Sonstiges', unit: 'g', emoji: '🥣', sort_order: 7 },
        { name: 'Yoghurt', item_type: 'Sonstiges', unit: 'g', emoji: '🥛', sort_order: 8 },
        { name: 'Milch', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 9 },
        { name: 'Haferdrink', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 10 },
        { name: 'Nutella', item_type: 'Aufstriche', unit: 'g', emoji: '🍫', sort_order: 11 },
        { name: 'Hummus', item_type: 'Aufstriche', unit: 'g', emoji: '🫘', sort_order: 12 },
        { name: 'Vegiaufstrich', item_type: 'Aufstriche', unit: 'g', emoji: '🥬', sort_order: 13 },
        { name: 'Rührei ala Tim ohne Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 14 },
        { name: 'Rührei ala Tim mit Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 15 },
        { name: 'Marmelade Erdbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🍓', sort_order: 16 },
        { name: 'Marmelade Aprikose', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 17 },
        { name: 'Marmelade Pfirsich', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 18 },
        { name: 'Marmelade Himbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🫐', sort_order: 19 },
        { name: 'Kaffee', item_type: 'Getränke', unit: 'l', emoji: '☕', sort_order: 20 },
        { name: 'Tee', item_type: 'Getränke', unit: 'l', emoji: '🍵', sort_order: 21 },
        { name: 'Orangensaft', item_type: 'Getränke', unit: 'l', emoji: '🧃', sort_order: 22 },
        { name: 'Sonstiges', item_type: 'Sonstiges', unit: 'pieces', emoji: '📦', sort_order: 23 }
      ];
      
      for (const item of breakfastItems) {
        await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [breakfastId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
        );
      }
      
      console.log('✅ Deutsche Templates eingefügt!');
    }
    
    // Erstelle meal_item_selections Tabelle (Mengenauswahl)
    await client.query(`
      CREATE TABLE IF NOT EXISTS meal_item_selections (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        meal_item_id INTEGER REFERENCES meal_items(id) ON DELETE CASCADE,
        person_name VARCHAR(100) NOT NULL,
        quantity NUMERIC(10,2) DEFAULT 0,
        notes TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(meal_item_id, person_name)
      )
    `);
    
    // Migriere grill_events zu meals (meal_type='grill')
    const grillEventsExist = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'grill_events'
      )
    `);
    
    if (grillEventsExist.rows[0].exists) {
      // Kopiere grill_events zu meals
      await client.query(`
        INSERT INTO meals (event_id, name, meal_date, meal_time, description, sort_order, meal_type)
        SELECT event_id, title, grill_date, grill_time, description, sort_order, 'grill'
        FROM grill_events
        WHERE NOT EXISTS (
          SELECT 1 FROM meals m 
          WHERE m.name = grill_events.title 
          AND m.meal_date = grill_events.grill_date 
          AND m.meal_type = 'grill'
        )
      `);
      
      // Migriere grill_items zu meal_items
      await client.query(`
        INSERT INTO meal_items (meal_id, name, item_type, unit, sort_order)
        SELECT 
          m.id,
          gi.name,
          gi.item_type,
          gi.unit,
          gi.sort_order
        FROM grill_items gi
        JOIN grill_events ge ON gi.grill_event_id = ge.id
        JOIN meals m ON m.name = ge.title AND m.meal_date = ge.grill_date AND m.meal_type = 'grill'
        WHERE NOT EXISTS (
          SELECT 1 FROM meal_items mi
          WHERE mi.meal_id = m.id AND mi.name = gi.name
        )
      `);
      
      // Migriere grill_selections zu meal_item_selections
      await client.query(`
        INSERT INTO meal_item_selections (event_id, meal_item_id, person_name, quantity, notes)
        SELECT 
          ge.event_id,
          mi.id,
          gs.person_name,
          gs.quantity,
          gs.notes
        FROM grill_selections gs
        JOIN grill_items gi ON gs.grill_item_id = gi.id
        JOIN grill_events ge ON gi.grill_event_id = ge.id
        JOIN meals m ON m.name = ge.title AND m.meal_date = ge.grill_date AND m.meal_type = 'grill'
        JOIN meal_items mi ON mi.meal_id = m.id AND mi.name = gi.name
        WHERE NOT EXISTS (
          SELECT 1 FROM meal_item_selections mis
          WHERE mis.meal_item_id = mi.id AND mis.person_name = gs.person_name
        )
      `);
      
      // Lösche alte Grill-Tabellen
      await client.query(`DROP TABLE IF EXISTS grill_selections CASCADE`);
      await client.query(`DROP TABLE IF EXISTS grill_items CASCADE`);
      await client.query(`DROP TABLE IF EXISTS grill_events CASCADE`);
    }
    
    // Migriere breakfast_events zu meals (meal_type='breakfast')
    const breakfastEventsExist = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'breakfast_events'
      )
    `);
    
    if (breakfastEventsExist.rows[0].exists) {
      // Kopiere breakfast_events zu meals
      await client.query(`
        INSERT INTO meals (event_id, name, meal_date, meal_time, description, sort_order, meal_type)
        SELECT event_id, title, breakfast_date, breakfast_time, description, sort_order, 'breakfast'
        FROM breakfast_events
        WHERE NOT EXISTS (
          SELECT 1 FROM meals m 
          WHERE m.name = breakfast_events.title 
          AND m.meal_date = breakfast_events.breakfast_date 
          AND m.meal_type = 'breakfast'
        )
      `);
      
      // Migriere breakfast_items zu meal_items
      await client.query(`
        INSERT INTO meal_items (meal_id, name, item_type, unit, sort_order)
        SELECT 
          m.id,
          bi.name,
          bi.item_type,
          bi.unit,
          bi.sort_order
        FROM breakfast_items bi
        JOIN breakfast_events be ON bi.breakfast_event_id = be.id
        JOIN meals m ON m.name = be.title AND m.meal_date = be.breakfast_date AND m.meal_type = 'breakfast'
        WHERE NOT EXISTS (
          SELECT 1 FROM meal_items mi
          WHERE mi.meal_id = m.id AND mi.name = bi.name
        )
      `);
      
      // Migriere breakfast_selections zu meal_item_selections
      await client.query(`
        INSERT INTO meal_item_selections (event_id, meal_item_id, person_name, quantity, notes)
        SELECT 
          be.event_id,
          mi.id,
          bs.person_name,
          bs.quantity,
          bs.notes
        FROM breakfast_selections bs
        JOIN breakfast_items bi ON bs.breakfast_item_id = bi.id
        JOIN breakfast_events be ON bi.breakfast_event_id = be.id
        JOIN meals m ON m.name = be.title AND m.meal_date = be.breakfast_date AND m.meal_type = 'breakfast'
        JOIN meal_items mi ON mi.meal_id = m.id AND mi.name = bi.name
        WHERE NOT EXISTS (
          SELECT 1 FROM meal_item_selections mis
          WHERE mis.meal_item_id = mi.id AND mis.person_name = bs.person_name
        )
      `);
      
      // Lösche alte Frühstück-Tabellen
      await client.query(`DROP TABLE IF EXISTS breakfast_selections CASCADE`);
      await client.query(`DROP TABLE IF EXISTS breakfast_items CASCADE`);
      await client.query(`DROP TABLE IF EXISTS breakfast_events CASCADE`);
    }
    
    // ==================== GRILL-SYSTEM (ALT - WIRD MIGRIERT) ====================
    // Grill-Events pro Event (z.B. "Grillabend Samstag")
    await client.query(`
      CREATE TABLE IF NOT EXISTS grill_events (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        title VARCHAR(200) NOT NULL,
        grill_date DATE NOT NULL,
        grill_time TIME NOT NULL,
        description TEXT DEFAULT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Grill-Items pro Grill-Event (z.B. "Bratwurst", "Knoblauchbaguette")
    await client.query(`
      CREATE TABLE IF NOT EXISTS grill_items (
        id SERIAL PRIMARY KEY,
        grill_event_id INTEGER REFERENCES grill_events(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        item_type VARCHAR(50) DEFAULT 'meat',
        unit VARCHAR(20) DEFAULT 'pieces',
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Grill-Auswahl pro Person
    await client.query(`
      CREATE TABLE IF NOT EXISTS grill_selections (
        id SERIAL PRIMARY KEY,
        grill_event_id INTEGER REFERENCES grill_events(id) ON DELETE CASCADE,
        grill_item_id INTEGER REFERENCES grill_items(id) ON DELETE CASCADE,
        person_name VARCHAR(100) NOT NULL,
        quantity INTEGER DEFAULT 0,
        notes TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(grill_event_id, grill_item_id, person_name)
      )
    `);
    
    // ==================== FRÜHSTÜCK-SYSTEM ====================
    // Frühstück-Events pro Event (z.B. "Frühstück Samstag")
    await client.query(`
      CREATE TABLE IF NOT EXISTS breakfast_events (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        title VARCHAR(200) NOT NULL,
        breakfast_date DATE NOT NULL,
        breakfast_time TIME NOT NULL,
        description TEXT DEFAULT NULL,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Frühstück-Items pro Frühstück-Event (z.B. "Brötchen", "Joghurt")
    await client.query(`
      CREATE TABLE IF NOT EXISTS breakfast_items (
        id SERIAL PRIMARY KEY,
        breakfast_event_id INTEGER REFERENCES breakfast_events(id) ON DELETE CASCADE,
        name VARCHAR(200) NOT NULL,
        item_type VARCHAR(50) DEFAULT 'bread',
        unit VARCHAR(20) DEFAULT 'pieces',
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Frühstück-Auswahl pro Person
    await client.query(`
      CREATE TABLE IF NOT EXISTS breakfast_selections (
        id SERIAL PRIMARY KEY,
        breakfast_event_id INTEGER REFERENCES breakfast_events(id) ON DELETE CASCADE,
        breakfast_item_id INTEGER REFERENCES breakfast_items(id) ON DELETE CASCADE,
        person_name VARCHAR(100) NOT NULL,
        quantity INTEGER DEFAULT 0,
        notes TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(breakfast_event_id, breakfast_item_id, person_name)
      )
    `);
    
    console.log('✅ Datenbank-Tabellen bereit');

    // ==================== AUTO-MIGRATION: Maitreffen 2026 ====================
    // Prüfe ob ein Event existiert, falls nicht, lege Maitreffen 2026 an
    const eventCheck = await client.query('SELECT id FROM events LIMIT 1');
    
    if (eventCheck.rows.length === 0) {
      console.log('📦 Kein Event gefunden, lege Maitreffen 2026 an...');
      
      // Event anlegen
      const eventResult = await client.query(`
        INSERT INTO events (slug, name, description, start_date, end_date, location_name, location_address, location_url, check_in_time, check_out_time, is_active)
        VALUES ('maitreffen', 'Maitreffen 2026', 'Das jährliche Brettspieltreffen der Brettspielfamilie', '2026-05-13', '2026-05-17', 'Evangelisches Freizeitheim Halbe', 'Kirchstraße 7, 15757 Halbe', 'https://www.freizeitheim-halbe.de', '16:00', '11:00', true)
        RETURNING id
      `);
      
      const eventId = eventResult.rows[0].id;
      console.log(`✅ Event angelegt (ID: ${eventId})`);
      
      // KEINE automatischen Zimmer mehr - Admin muss sie manuell anlegen!
      // Grund: Jedes Event hat unterschiedliche Locations mit unterschiedlichen Zimmern
      console.log(`✅ Event angelegt - Zimmer bitte im Admin-Panel anlegen`);
      
      // Bestehende Daten mit Event verknüpfen
      const bookingsLinked = await client.query('UPDATE bookings SET event_id = $1 WHERE event_id IS NULL', [eventId]);
      const gamesLinked = await client.query('UPDATE games SET event_id = $1 WHERE event_id IS NULL', [eventId]);
      const waitlistLinked = await client.query('UPDATE waitlist SET event_id = $1 WHERE event_id IS NULL', [eventId]);
      
      if (bookingsLinked.rowCount > 0 || gamesLinked.rowCount > 0 || waitlistLinked.rowCount > 0) {
        console.log(`✅ Bestehende Daten verknüpft: ${bookingsLinked.rowCount} Buchungen, ${gamesLinked.rowCount} Spiele, ${waitlistLinked.rowCount} Warteliste`);
      }
    } else {
      // Event existiert - prüfe ob es verwaiste Daten gibt und verknüpfe sie mit aktivem Event
      const activeEvent = await client.query('SELECT id FROM events WHERE is_active = true LIMIT 1');
      if (activeEvent.rows.length > 0) {
        const eventId = activeEvent.rows[0].id;
        const orphanedBookings = await client.query('UPDATE bookings SET event_id = $1 WHERE event_id IS NULL', [eventId]);
        const orphanedGames = await client.query('UPDATE games SET event_id = $1 WHERE event_id IS NULL', [eventId]);
        const orphanedWaitlist = await client.query('UPDATE waitlist SET event_id = $1 WHERE event_id IS NULL', [eventId]);
        
        if (orphanedBookings.rowCount > 0 || orphanedGames.rowCount > 0 || orphanedWaitlist.rowCount > 0) {
          console.log(`✅ Verwaiste Daten verknüpft: ${orphanedBookings.rowCount} Buchungen, ${orphanedGames.rowCount} Spiele, ${orphanedWaitlist.rowCount} Warteliste`);
        }
      }
    }
    
    // Zimmer-Migrations entfernt - jedes Event hat eigene Zimmer
  } catch (err) {
    console.error('❌ Fehler beim Initialisieren der Datenbank:', err.message);
  } finally {
    client.release();
  }
}

// API Routes

// Health Check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ==================== EVENT API ====================

// Aktuelles Event abrufen (basierend auf Subdomain/aktivem Event)
app.get('/api/event', async (req, res) => {
  if (!req.event) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  try {
    // Zimmer für dieses Event laden
    const roomsResult = await pool.query(
      'SELECT * FROM event_rooms WHERE event_id = $1 ORDER BY sort_order, room_name',
      [req.event.id]
    );
    
    res.json({
      ...req.event,
      rooms: roomsResult.rows
    });
  } catch (err) {
    console.error('Fehler beim Laden des Events:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Öffentliche Event-Liste (für die Treffen-Übersicht auf der neuen Seite).
app.get('/api/events', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT slug, name, start_date, end_date, location_name AS location, is_active, is_booking_open
       FROM events
       ORDER BY is_active DESC, start_date DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler beim Laden der Events:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== ADMIN API ====================

// Admin-Passwort (Notfall-Fallback)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

// Neue Login-App (Better Auth, Magic-Link). Die Treffen-App teilt sich deren
// Session über das domainweite *.brettspielfamilie.de-Cookie und validiert es
// server-zu-server gegen /api/auth/get-session (keine eigene Session mehr).
const AUTH_APP_URL = process.env.AUTH_APP_URL || 'https://brettspielfamilie.de';

// Gemeinsames Geheimnis fuer server-zu-server-Benachrichtigungen an die Hauptseite.
// Fehlt es, laeuft alles weiter – nur ohne E-Mail (die Anfragen stehen ja auf der Seite).
const INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || '';

/**
 * Schickt eine Benachrichtigung an ein Vereinskonto (Mitfahrten, Bettwechsel). Nur
 * moeglich, wenn die Buchung mit einem Konto verknuepft ist – Freitext-Buchungen haben
 * keine Adresse. Bewusst "fire and forget": eine fehlgeschlagene Mail darf die
 * ausloesende Aktion nicht kippen.
 */
function notifyMember(userId, { subject, text }) {
  if (!userId || !INTERNAL_API_TOKEN) return;
  fetch(`${AUTH_APP_URL}/api/ride-notify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': INTERNAL_API_TOKEN },
    body: JSON.stringify({ userId, subject, text })
  }).catch(err => console.error('Benachrichtigung fehlgeschlagen:', err.message));
}

// Holt die aktuelle Better-Auth-Session, indem das eingehende Cookie an die
// Login-App weitergereicht wird. Ergebnis pro Request cachen. Liefert das
// User-Objekt (inkl. role) oder null.
async function getSession(req) {
  if (req._sessionResolved) return req._session;
  req._sessionResolved = true;
  req._session = null;
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  try {
    const r = await fetch(`${AUTH_APP_URL}/api/auth/get-session`, {
      headers: { Cookie: cookie, Accept: 'application/json' }
    });
    if (r.ok) {
      const data = await r.json();
      if (data && data.user) req._session = data.user;
    }
  } catch (err) {
    console.error('Session-Check fehlgeschlagen:', err.message);
  }
  return req._session;
}

const isAdminUser = (user) => !!user && ['admin', 'vorstand'].includes(user.role);

// Admin-Auth Middleware: Better-Auth-Session mit Admin-/Vorstands-Rolle,
// alternativ das Admin-Passwort als Notfall-Fallback.
const adminAuth = async (req, res, next) => {
  if (req.headers['x-admin-token'] === ADMIN_PASSWORD) {
    return next();
  }
  const user = await getSession(req);
  if (isAdminUser(user)) {
    req.authUser = user;
    return next();
  }
  return res.status(401).json({ error: 'Nicht autorisiert' });
};

// Admin Login (Passwort-Fallback)
app.post('/api/admin/auth', (req, res) => {
  const { password } = req.body;
  if (password === ADMIN_PASSWORD) {
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Falsches Passwort' });
  }
});

// ==================== LOGIN (Better Auth, neue App) ====================

// Session-Status – liefert das gleiche Shape wie früher der WP-Proxy, damit das
// Frontend unverändert weiterläuft (liest logged_in / name / is_admin).
app.get('/api/auth/me', async (req, res) => {
  const user = await getSession(req);
  if (!user) return res.json({ logged_in: false });
  res.json({
    logged_in: true,
    id: user.id,
    name: user.name || null,
    display_name: user.name || null,
    email: user.email || null,
    is_admin: isAdminUser(user)
  });
});

// Login-Redirect URL -> neue Login-Seite mit Rücksprung zur aktuellen Seite.
app.get('/api/auth/login-url', (req, res) => {
  const returnUrl = req.query.return || req.headers.referer || '/';
  const loginUrl = `${AUTH_APP_URL}/mitglieder/login?redirect=${encodeURIComponent(returnUrl)}`;
  res.json({ url: loginUrl });
});

// Eigene Spielsammlung (aus der neuen App) für den Wunsch-Abgleich. Reicht das
// Cookie server-zu-server an die Login-App weiter (Muster wie getSession).
app.get('/api/my-collection', async (req, res) => {
  const cookie = req.headers.cookie;
  if (!cookie) return res.json({ loggedIn: false, bggIds: [] });
  try {
    const r = await fetch(`${AUTH_APP_URL}/api/my-collection`, {
      headers: { Cookie: cookie, Accept: 'application/json' }
    });
    if (!r.ok) return res.json({ loggedIn: false, bggIds: [], games: [] });
    const data = await r.json();
    res.json({
      loggedIn: !!data.loggedIn,
      bggIds: Array.isArray(data.bggIds) ? data.bggIds : [],
      games: Array.isArray(data.games) ? data.games : []
    });
  } catch (err) {
    console.error('my-collection Proxy fehlgeschlagen:', err.message);
    res.json({ loggedIn: false, bggIds: [], games: [] });
  }
});

// Spiel zur eigenen Sammlung (neue App) hinzufügen – reicht Cookie + Body weiter.
app.post('/api/my-collection', async (req, res) => {
  const cookie = req.headers.cookie;
  if (!cookie) return res.status(401).json({ ok: false, error: 'not-logged-in' });
  try {
    const r = await fetch(`${AUTH_APP_URL}/api/my-collection`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ bggId: req.body?.bggId })
    });
    const data = await r.json().catch(() => ({ ok: false }));
    res.status(r.status).json(data);
  } catch (err) {
    console.error('my-collection POST Proxy fehlgeschlagen:', err.message);
    res.status(500).json({ ok: false });
  }
});

// Status der verbindlichen Anmeldungen (aus der neuen App) für die „angemeldet/
// bezahlt"-Badges an den Betten. Nur für den Vorstand – reicht das Cookie server-zu-
// server weiter; die neue App gibt für Nicht-Admins authorized:false zurück.
app.get('/api/treffen-status', async (req, res) => {
  const cookie = req.headers.cookie;
  const slug = req.event?.slug;
  if (!cookie || !slug) return res.json({ authorized: false, people: [] });
  try {
    const r = await fetch(`${AUTH_APP_URL}/api/treffen-status/${encodeURIComponent(slug)}`, {
      headers: { Cookie: cookie, Accept: 'application/json' }
    });
    if (!r.ok) return res.json({ authorized: false, people: [], byUser: {} });
    const data = await r.json();
    res.json({
      authorized: !!data.authorized,
      people: Array.isArray(data.people) ? data.people : [],
      byUser: data.byUser && typeof data.byUser === 'object' ? data.byUser : {}
    });
  } catch (err) {
    console.error('treffen-status Proxy fehlgeschlagen:', err.message);
    res.json({ authorized: false, people: [], byUser: {} });
  }
});

// Eigener Status der verbindlichen Anmeldung (aus der neuen App): Link zur Anmeldung,
// ob die eingeloggte Person angemeldet ist, Zahlungsstatus und angemeldete Personen.
// Für die Statusanzeige oben und den Hinweis am Ende der Zimmerbuchung. Ohne Login
// kommt nur der Link zurück (registered: false).
app.get('/api/meine-anmeldung', async (req, res) => {
  const slug = req.event?.slug;
  const empty = { anmeldungUrl: null, loggedIn: false, registered: false, paymentStatus: null, paymentDeadline: null, participants: [] };
  if (!slug) return res.json(empty);
  try {
    const headers = { Accept: 'application/json' };
    if (req.headers.cookie) headers.Cookie = req.headers.cookie;
    const r = await fetch(`${AUTH_APP_URL}/api/meine-treffen-anmeldung/${encodeURIComponent(slug)}`, { headers });
    if (!r.ok) return res.json(empty);
    const data = await r.json();
    res.json({
      anmeldungUrl: typeof data.anmeldungUrl === 'string' ? data.anmeldungUrl : null,
      loggedIn: !!data.loggedIn,
      registered: !!data.registered,
      paymentStatus: data.paymentStatus === 'paid' || data.paymentStatus === 'open' ? data.paymentStatus : null,
      paymentDeadline: typeof data.paymentDeadline === 'string' ? data.paymentDeadline : null,
      participants: Array.isArray(data.participants) ? data.participants.filter(n => typeof n === 'string') : []
    });
  } catch (err) {
    console.error('meine-anmeldung Proxy fehlgeschlagen:', err.message);
    res.json(empty);
  }
});

// Alle Events auflisten
app.get('/api/admin/events', adminAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM events ORDER BY start_date DESC');
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Hilfsfunktion: Bahnhof-Liste validieren/normalisieren
function normalizeStations(stations) {
  if (!Array.isArray(stations)) return [];
  return stations
    .filter(s => s && typeof s.name === 'string' && s.name.trim())
    .map(s => ({
      name: s.name.trim(),
      duration: (s.duration != null && s.duration !== '') ? String(s.duration).trim() : null,
      recommended: !!s.recommended
    }))
    .slice(0, 20); // Sicherheitslimit
}

// Neues Event erstellen
app.post('/api/admin/events', adminAuth, async (req, res) => {
  const { slug, name, description, startDate, endDate, locationName, locationAddress, locationUrl, checkInTime, checkOutTime, arrivalStation, arrivalStations, pickupRequired, houseInfo } = req.body;
  
  if (!slug?.trim() || !name?.trim() || !startDate || !endDate) {
    return res.status(400).json({ error: 'slug, name, startDate und endDate sind erforderlich' });
  }
  
  try {
    const stations = normalizeStations(arrivalStations);
    const result = await pool.query(
      `INSERT INTO events (slug, name, description, start_date, end_date, location_name, location_address, location_url, check_in_time, check_out_time, arrival_station, arrival_stations, pickup_required, house_info)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [slug.trim().toLowerCase(), name.trim(), description || null, startDate, endDate, locationName || null, locationAddress || null, locationUrl || null, checkInTime || '15:00', checkOutTime || '11:00', arrivalStation || null, JSON.stringify(stations), !!pickupRequired, houseInfo?.trim() || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Event aktualisieren
app.put('/api/admin/events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { slug, name, description, startDate, endDate, locationName, locationAddress, locationUrl, checkInTime, checkOutTime, arrivalStation, arrivalStations, pickupRequired, houseInfo } = req.body;
  
  try {
    const stations = normalizeStations(arrivalStations);
    const result = await pool.query(
      `UPDATE events SET slug = $1, name = $2, description = $3, start_date = $4, end_date = $5, 
       location_name = $6, location_address = $7, location_url = $8, check_in_time = $9, check_out_time = $10, arrival_station = $12,
       arrival_stations = $13, pickup_required = $14, house_info = $15
       WHERE id = $11 RETURNING *`,
      [slug, name, description || null, startDate, endDate, locationName || null, locationAddress || null, locationUrl || null, checkInTime || '15:00', checkOutTime || '11:00', id, arrivalStation || null, JSON.stringify(stations), !!pickupRequired, houseInfo?.trim() || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Event löschen
app.delete('/api/admin/events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  
  try {
    await pool.query('DELETE FROM events WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Event aktivieren (nur eines kann aktiv sein)
app.post('/api/admin/events/:id/activate', adminAuth, async (req, res) => {
  const { id } = req.params;
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE events SET is_active = false');
    await client.query('UPDATE events SET is_active = true WHERE id = $1', [id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Zimmer zu Event hinzufügen
app.post('/api/admin/events/:eventId/rooms', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  const { roomName, floor, bedsCount, hasPrivateBath, isAccessible, notes, sortOrder } = req.body;
  
  if (!roomName?.trim() || !bedsCount) {
    return res.status(400).json({ error: 'roomName und bedsCount sind erforderlich' });
  }
  
  try {
    const result = await pool.query(
      `INSERT INTO event_rooms (event_id, room_name, floor, beds_count, has_private_bath, is_accessible, notes, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [eventId, roomName.trim(), floor || null, bedsCount, hasPrivateBath || false, isAccessible || false, notes || null, sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Alle Zimmer eines Events abrufen
app.get('/api/admin/events/:eventId/rooms', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  
  try {
    const result = await pool.query(
      'SELECT * FROM event_rooms WHERE event_id = $1 ORDER BY sort_order, room_name',
      [eventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Zimmer aktualisieren
app.put('/api/admin/rooms/:roomId', adminAuth, async (req, res) => {
  const { roomId } = req.params;
  const { roomName, floor, bedsCount, hasPrivateBath, isAccessible, notes, sortOrder } = req.body;
  
  try {
    const result = await pool.query(
      `UPDATE event_rooms SET room_name = $1, floor = $2, beds_count = $3, has_private_bath = $4, is_accessible = $5, notes = $6, sort_order = $7
       WHERE id = $8 RETURNING *`,
      [roomName, floor || null, bedsCount, hasPrivateBath || false, isAccessible || false, notes || null, sortOrder || 0, roomId]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Zimmer löschen
app.delete('/api/admin/rooms/:roomId', adminAuth, async (req, res) => {
  const { roomId } = req.params;
  
  try {
    await pool.query('DELETE FROM event_rooms WHERE id = $1', [roomId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== ADMIN: NUTZERVERWALTUNG ====================

// Alle Nutzer auflisten
app.get('/api/admin/users', adminAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, pin_hash IS NOT NULL as has_pin, is_admin, created_at, last_login FROM users ORDER BY name ASC');
    // pin_hash nicht zurückgeben, nur ob einer gesetzt ist
    res.json(result.rows.map(u => ({
      ...u,
      pin_hash: u.has_pin ? 'set' : null
    })));
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// PIN zurücksetzen
app.post('/api/admin/users/:id/reset-pin', adminAuth, async (req, res) => {
  const { id } = req.params;
  
  try {
    await pool.query('UPDATE users SET pin_hash = NULL WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin-Status ändern
app.post('/api/admin/users/:id/admin', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { isAdmin } = req.body;
  
  try {
    await pool.query('UPDATE users SET is_admin = $1 WHERE id = $2', [isAdmin, id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== BUCHUNGEN ====================

// Freie Mitfahrplätze immer auf 0–6 begrenzen (verhindert z. B. „12“ durch Vertippen).
const clampSeats = (v) => Math.min(6, Math.max(0, parseInt(v, 10) || 0));

// Alle Buchungen abrufen (für aktuelles Event)
app.get('/api/bookings', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  try {
    // Account-Bindung datensparsam ausliefern: `linked` für alle, die konkrete `userId`
    // nur für den Vorstand oder den eigenen Account (keine fremden IDs offenlegen).
    const viewer = await getSession(req);
    const viewerIsAdmin = viewer ? isAdminUser(viewer) : false;
    const result = await pool.query('SELECT * FROM bookings WHERE event_id = $1', [req.eventId]);
    const bookings = {};
    result.rows.forEach(row => {
      const showUserId = row.user_id && (viewerIsAdmin || row.user_id === viewer?.id);
      bookings[row.bed_id] = {
        name: row.name,
        bookedAt: row.booked_at,
        status: row.status || 'booked',
        blockedBy: row.blocked_by,
        arrivalDate: row.arrival_date,
        departureDate: row.departure_date,
        transport: row.transport,
        needsPickup: row.needs_pickup,
        canOfferRide: row.can_offer_ride,
        seatsAvailable: row.seats_available,
        departureCity: row.departure_city,
        trainStation: row.train_station,
        trainTime: row.train_time,
        trainNumber: row.train_number,
        arrivalStation: row.arrival_station,
        arrivalTime: row.arrival_time,
        departureTime: row.departure_time,
        linked: !!row.user_id,
        userId: showUserId ? row.user_id : null,
        registrationId: viewerIsAdmin ? (row.registration_id || null) : null
      };
    });
    res.json(bookings);
  } catch (err) {
    console.error('Fehler beim Abrufen der Buchungen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== MITFAHRGELEGENHEITEN ====================
// Angebote entstehen aus der Buchung (can_offer_ride + seats_available). Hier kommt
// die Gegenseite dazu: anfragen, zu-/absagen, zurueckziehen.

/** Alle Anfragen eines Events, gruppiert nach Angebot. */
app.get('/api/rides/requests', async (req, res) => {
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  try {
    const r = await pool.query(
      `SELECT id, offer_bed_id, requester_bed_id, requester_name, requester_user_id,
              message, status, created_at
         FROM ride_requests WHERE event_id = $1 ORDER BY created_at`,
      [req.eventId]
    );
    const byOffer = {};
    r.rows.forEach(row => {
      (byOffer[row.offer_bed_id] = byOffer[row.offer_bed_id] || []).push({
        id: row.id,
        offerBedId: row.offer_bed_id,
        requesterBedId: row.requester_bed_id,
        requesterName: row.requester_name,
        requesterUserId: row.requester_user_id,
        message: row.message,
        status: row.status,
        createdAt: row.created_at
      });
    });
    res.json(byOffer);
  } catch (err) {
    console.error('Fehler beim Abrufen der Mitfahr-Anfragen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

/** Mitfahren anfragen. */
app.post('/api/rides/:offerBedId/requests', async (req, res) => {
  const { offerBedId } = req.params;
  const { requesterBedId, requesterName, message } = req.body || {};
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });

  const name = (requesterName || '').trim();
  if (!name) return res.status(400).json({ error: 'Bitte gib deinen Namen an.' });

  try {
    const offer = await pool.query(
      `SELECT bed_id, name, can_offer_ride, seats_available, user_id
         FROM bookings WHERE event_id = $1 AND bed_id = $2`,
      [req.eventId, offerBedId]
    );
    if (offer.rowCount === 0 || !offer.rows[0].can_offer_ride) {
      return res.status(404).json({ error: 'Dieses Angebot gibt es nicht mehr.' });
    }
    // Nicht bei sich selbst mitfahren.
    if (requesterBedId && requesterBedId === offerBedId) {
      return res.status(400).json({ error: 'Das ist dein eigenes Angebot.' });
    }
    // Doppelte offene Anfrage derselben Person verhindern.
    const dup = await pool.query(
      `SELECT id FROM ride_requests
        WHERE event_id = $1 AND offer_bed_id = $2 AND status IN ('pending','accepted')
          AND (($3::varchar IS NOT NULL AND requester_bed_id = $3) OR lower(requester_name) = lower($4))`,
      [req.eventId, offerBedId, requesterBedId || null, name]
    );
    if (dup.rowCount > 0) {
      return res.status(409).json({ error: 'Du hast hier schon angefragt.' });
    }

    const sessionUser = await getSession(req);
    const ins = await pool.query(
      `INSERT INTO ride_requests (event_id, offer_bed_id, requester_bed_id, requester_name, requester_user_id, message)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.eventId, offerBedId, requesterBedId || null, name, sessionUser?.id || null, (message || '').trim() || null]
    );

    notifyMember(offer.rows[0].user_id, {
      subject: `Mitfahr-Anfrage von ${name}`,
      text: `${name} moechte bei dir mitfahren.` +
            ((message || '').trim() ? `\n\nNachricht: ${message.trim()}` : '') +
            `\n\nZu-/Absagen kannst du auf der Treffenseite.`
    });

    res.json({ success: true, id: ins.rows[0].id });
  } catch (err) {
    console.error('Fehler beim Anlegen der Mitfahr-Anfrage:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

/** Zusagen oder ablehnen (durch die fahrende Person). */
app.post('/api/rides/requests/:id/:decision', async (req, res) => {
  const { id, decision } = req.params;
  if (!['accept', 'decline'].includes(decision)) {
    return res.status(400).json({ error: 'Unbekannte Aktion' });
  }
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      `SELECT * FROM ride_requests WHERE id = $1 AND event_id = $2 FOR UPDATE`,
      [id, req.eventId]
    );
    if (cur.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Anfrage nicht gefunden' });
    }
    const reqRow = cur.rows[0];

    if (decision === 'accept') {
      const offer = await client.query(
        `SELECT name, seats_available FROM bookings WHERE event_id = $1 AND bed_id = $2`,
        [req.eventId, reqRow.offer_bed_id]
      );
      const seats = offer.rows[0]?.seats_available || 0;
      const taken = await client.query(
        `SELECT COUNT(*)::int AS n FROM ride_requests
          WHERE event_id = $1 AND offer_bed_id = $2 AND status = 'accepted' AND id <> $3`,
        [req.eventId, reqRow.offer_bed_id, id]
      );
      if (taken.rows[0].n >= seats) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Es sind keine Plaetze mehr frei.' });
      }
    }

    await client.query(
      `UPDATE ride_requests SET status = $1, decided_at = NOW() WHERE id = $2`,
      [decision === 'accept' ? 'accepted' : 'declined', id]
    );
    await client.query('COMMIT');

    const driver = await pool.query(
      `SELECT name FROM bookings WHERE event_id = $1 AND bed_id = $2`,
      [req.eventId, reqRow.offer_bed_id]
    );
    const driverName = driver.rows[0]?.name || 'Die fahrende Person';
    notifyMember(reqRow.requester_user_id, {
      subject: decision === 'accept' ? 'Mitfahrt zugesagt' : 'Mitfahrt leider abgesagt',
      text: decision === 'accept'
        ? `${driverName} hat dir einen Platz zugesagt. Details klaert ihr am besten direkt.`
        : `${driverName} kann dich leider nicht mitnehmen. Vielleicht passt ein anderes Angebot.`
    });

    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler bei der Entscheidung zur Mitfahr-Anfrage:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

/** Eigene Anfrage zurueckziehen. */
app.delete('/api/rides/requests/:id', async (req, res) => {
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  try {
    await pool.query('DELETE FROM ride_requests WHERE id = $1 AND event_id = $2', [req.params.id, req.eventId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler beim Zuruecknehmen der Mitfahr-Anfrage:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Buchung erstellen/aktualisieren
app.post('/api/bookings/:bedId', async (req, res) => {
  const { bedId } = req.params;
  const { name, roomRestriction, roomBeds, arrivalDate, departureDate, arrivalTime, departureTime, transport, needsPickup, canOfferRide, seatsAvailable, departureCity, trainStation, trainTime, trainNumber, arrivalStation } = req.body;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }

  // Eingeloggte Nutzer werden automatisch mit der Buchung verknüpft (user_id) – außer
  // bei Mitreisenden (linkAccount: false): die gehören nicht zum Konto der buchenden
  // Person und sollen ihr Bett später mit dem eigenen Konto übernehmen können.
  const sessionUser = await getSession(req);
  const uid = req.body.linkAccount === false ? null : (sessionUser?.id || null);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Hauptbuchung erstellen
    await client.query(`
      INSERT INTO bookings (event_id, bed_id, name, booked_at, status, blocked_by, arrival_date, departure_date, arrival_time, departure_time, transport, needs_pickup, can_offer_ride, seats_available, departure_city, train_station, train_time, train_number, arrival_station, user_id)
      VALUES ($1, $2, $3, CURRENT_TIMESTAMP, 'booked', NULL, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (event_id, bed_id)
      DO UPDATE SET name = $3, booked_at = CURRENT_TIMESTAMP, status = 'booked', blocked_by = NULL,
                    arrival_date = $4, departure_date = $5, arrival_time = $6, departure_time = $7, transport = $8, needs_pickup = $9,
                    can_offer_ride = $10, seats_available = $11, departure_city = $12,
                    train_station = $13, train_time = $14, train_number = $15, arrival_station = $16,
                    user_id = COALESCE($17, bookings.user_id)
    `, [req.eventId, bedId, name.trim(), arrivalDate || null, departureDate || null, arrivalTime || null, departureTime || null, transport || null, needsPickup || false, canOfferRide || false, clampSeats(seatsAvailable), departureCity || null, trainStation || null, trainTime || null, trainNumber || null, arrivalStation || null, uid]);
    
    // Zimmer-Einschränkung setzen
    if (roomRestriction && roomRestriction !== 'none' && roomBeds && Array.isArray(roomBeds)) {
      for (const otherBedId of roomBeds) {
        if (otherBedId !== bedId) {
          const existing = await client.query('SELECT * FROM bookings WHERE event_id = $1 AND bed_id = $2', [req.eventId, otherBedId]);
          if (existing.rows.length === 0) {
            let status, displayName;
            
            if (roomRestriction === 'blocked') {
              status = 'blocked';
              displayName = `🔒 ${name.trim()}`;
            } else if (roomRestriction === 'women') {
              status = 'women_only';
              displayName = '♀️ Frauenzimmer';
            } else if (roomRestriction === 'men') {
              status = 'men_only';
              displayName = '♂️ Männerzimmer';
            }
            
            if (status) {
              await client.query(`
                INSERT INTO bookings (event_id, bed_id, name, booked_at, status, blocked_by)
                VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)
              `, [req.eventId, otherBedId, displayName, status, bedId]);
            }
          }
        }
      }
    }
    
    await client.query('COMMIT');
    res.json({ success: true, bedId, name });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler beim Speichern der Buchung:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

/**
 * Gibt es dieses Bett im Zimmerplan dieses Events? Schuetzt davor, dass eine Buchung
 * auf einem Platz landet, den der Plan gar nicht kennt – sie waere dann unsichtbar.
 */
async function bedExists(client, eventId, bedId) {
  const m = /^zi(\d+)-bett(\d+)$/.exec(bedId || '');
  if (!m) return false;
  const r = await client.query(
    'SELECT beds_count FROM event_rooms WHERE id = $1 AND event_id = $2',
    [m[1], eventId]
  );
  const nr = Number(m[2]);
  return r.rowCount > 0 && nr >= 1 && nr <= r.rows[0].beds_count;
}

/** Menschenlesbares Bett-Label ("Zimmer 9 – Bett 2") aus einer Bett-ID. */
async function bedLabel(client, bedId) {
  const m = /^zi(\d+)-bett(\d+)$/.exec(bedId || '');
  if (!m) return bedId || 'Bett';
  const r = await client.query('SELECT room_name FROM event_rooms WHERE id = $1', [m[1]]);
  return r.rows[0] ? `${r.rows[0].room_name} – Bett ${m[2]}` : bedId;
}

/**
 * Bett wechseln – umziehen oder mit einer anderen Person tauschen.
 *
 * Bewusst ein Umhängen der bestehenden Buchungszeile statt „stornieren und neu buchen":
 * Reisedaten, Bahn-Angaben, Account-Verknüpfung und das Mitfahrangebot samt Anfragen
 * ziehen mit um. Essens-, Frühstücks- und Spielewünsche hängen ohnehin am Namen und
 * bleiben davon unberührt.
 */
app.post('/api/bookings/:bedId/move', async (req, res) => {
  const from = req.params.bedId;
  const to = String(req.body?.targetBedId || '').trim();

  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  if (!to || to === from) return res.status(400).json({ error: 'Bitte ein anderes Bett auswählen.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (!(await bedExists(client, req.eventId, to))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Dieses Bett gibt es im Zimmerplan nicht.' });
    }

    // Beide Betten in fester Reihenfolge sperren, damit sich zwei gleichzeitige
    // Wechsel nicht verklemmen.
    const locked = await client.query(
      `SELECT * FROM bookings WHERE event_id = $1 AND bed_id = ANY($2::varchar[])
         ORDER BY bed_id FOR UPDATE`,
      [req.eventId, [from, to]]
    );
    const src = locked.rows.find(r => r.bed_id === from);
    const dst = locked.rows.find(r => r.bed_id === to);

    if (!src) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Diese Buchung gibt es nicht mehr.' });
    }
    if (src.status !== 'booked') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Nur echte Buchungen können umziehen.' });
    }

    // Ein reserviertes Zielbett ist nur dann kein Hindernis, wenn die Reservierung
    // zur umziehenden Buchung selbst gehört.
    const reserviert = dst && dst.status !== 'booked';
    if (reserviert && dst.blocked_by !== from) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Das Zielbett ist reserviert oder blockiert. Bitte zuerst freigeben.'
      });
    }
    if (reserviert) {
      await client.query('DELETE FROM bookings WHERE event_id = $1 AND bed_id = $2', [req.eventId, to]);
    }

    const tausch = !!dst && dst.status === 'booked';

    if (tausch) {
      // Zwischenparken, weil (event_id, bed_id) eindeutig sein muss.
      await client.query('UPDATE bookings SET bed_id = $1 WHERE id = $2', [`__wechsel__${src.id}`, src.id]);
      await client.query('UPDATE bookings SET bed_id = $1 WHERE id = $2', [from, dst.id]);
      await client.query('UPDATE bookings SET bed_id = $1 WHERE id = $2', [to, src.id]);
    } else {
      await client.query('UPDATE bookings SET bed_id = $1 WHERE id = $2', [to, src.id]);
    }

    // Mitfahr-Anfragen zeigen auf Betten – sie müssen mitwandern, sonst hängt ein
    // Angebot plötzlich am falschen Platz.
    for (const col of ['offer_bed_id', 'requester_bed_id']) {
      if (tausch) {
        await client.query(
          `UPDATE ride_requests SET ${col} = CASE WHEN ${col} = $2 THEN $3 ELSE $2 END
             WHERE event_id = $1 AND ${col} IN ($2, $3)`,
          [req.eventId, from, to]
        );
      } else {
        await client.query(
          `UPDATE ride_requests SET ${col} = $3 WHERE event_id = $1 AND ${col} = $2`,
          [req.eventId, from, to]
        );
      }
    }

    // Betten, die für die umziehenden Buchungen blockiert waren, liegen jetzt im
    // falschen Zimmer – sie werden wieder frei.
    const beteiligt = tausch ? [from, to] : [from];
    const frei = await client.query(
      `DELETE FROM bookings WHERE event_id = $1 AND blocked_by = ANY($2::varchar[])
         AND status IN ('blocked', 'women_only', 'men_only') RETURNING bed_id`,
      [req.eventId, beteiligt]
    );

    const zielLabel = await bedLabel(client, to);
    const startLabel = await bedLabel(client, from);

    await client.query('COMMIT');

    // Wer getauscht wurde, erfährt davon – sofern die Buchung an ein Konto hängt.
    if (tausch && dst.user_id) {
      notifyMember(dst.user_id, {
        subject: 'Dein Bett beim Treffen wurde getauscht',
        text: `${src.name} hat mit dir die Betten getauscht.\n\n` +
              `Du liegst jetzt in: ${startLabel}\n(vorher: ${zielLabel})\n\n` +
              `Alle deine übrigen Angaben – Anreise, Mitfahrten, Essens- und Frühstückswünsche – ` +
              `sind unverändert. Auf der Treffenseite kannst du den Platz jederzeit wieder ändern.`
      });
    }

    res.json({
      success: true,
      mode: tausch ? 'swap' : 'move',
      bedId: to,
      otherName: tausch ? dst.name : null,
      freedBeds: frei.rowCount,
      label: zielLabel
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler beim Bettwechsel:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Buchung löschen
app.delete('/api/bookings/:bedId', async (req, res) => {
  const { bedId } = req.params;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM bookings WHERE event_id = $1 AND blocked_by = $2', [req.eventId, bedId]);
    await client.query('DELETE FROM bookings WHERE event_id = $1 AND bed_id = $2', [req.eventId, bedId]);
    await client.query('COMMIT');
    res.json({ success: true, bedId });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler beim Löschen der Buchung:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Einzelnes blockiertes/markiertes Bett freigeben
app.delete('/api/bookings/:bedId/unblock', async (req, res) => {
  const { bedId } = req.params;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  try {
    await pool.query("DELETE FROM bookings WHERE event_id = $1 AND bed_id = $2 AND status IN ('blocked', 'women_only', 'men_only')", [req.eventId, bedId]);
    res.json({ success: true, bedId });
  } catch (err) {
    console.error('Fehler beim Freigeben:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Markiertes Bett buchen (Frau/Mann bucht in Frauen-/Männerzimmer)
app.post('/api/bookings/:bedId/claim', async (req, res) => {
  const { bedId } = req.params;
  const { name, arrivalDate, departureDate, arrivalTime, departureTime, transport, needsPickup, canOfferRide, seatsAvailable, departureCity, trainStation, trainTime, trainNumber, arrivalStation } = req.body;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }

  try {
    await pool.query(`
      UPDATE bookings 
      SET name = $1, status = 'booked', booked_at = CURRENT_TIMESTAMP,
          arrival_date = $2, departure_date = $3, arrival_time = $4, departure_time = $5, transport = $6, needs_pickup = $7,
          can_offer_ride = $8, seats_available = $9, departure_city = $10,
          train_station = $11, train_time = $12, train_number = $13, arrival_station = $16
      WHERE event_id = $14 AND bed_id = $15 AND status IN ('women_only', 'men_only')
    `, [name.trim(), arrivalDate || null, departureDate || null, arrivalTime || null, departureTime || null, transport || null, needsPickup || false, canOfferRide || false, clampSeats(seatsAvailable), departureCity || null, trainStation || null, trainTime || null, trainNumber || null, req.eventId, bedId, arrivalStation || null]);
    
    res.json({ success: true, bedId, name });
  } catch (err) {
    console.error('Fehler beim Buchen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Eine bestehende (Freitext-)Buchung nachträglich dem eigenen Account zuordnen.
// Löst das „stornieren + neu buchen"-Problem, wenn man vor dem Login gebucht hat.
app.post('/api/bookings/:bedId/link-account', async (req, res) => {
  const user = await getSession(req);
  if (!user) return res.status(401).json({ error: 'Bitte zuerst einloggen' });
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  const { bedId } = req.params;
  try {
    const cur = await pool.query('SELECT user_id, status FROM bookings WHERE event_id = $1 AND bed_id = $2', [req.eventId, bedId]);
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Buchung nicht gefunden' });
    const row = cur.rows[0];
    if (row.status !== 'booked') return res.status(400).json({ error: 'Nur echte Buchungen können zugeordnet werden' });
    // Schon einem ANDEREN Account zugeordnet? Nur der Vorstand darf übernehmen.
    if (row.user_id && row.user_id !== user.id && !isAdminUser(user)) {
      return res.status(403).json({ error: 'Diese Buchung ist bereits einem anderen Account zugeordnet' });
    }
    await pool.query('UPDATE bookings SET user_id = $1 WHERE event_id = $2 AND bed_id = $3', [user.id, req.eventId, bedId]);
    res.json({ success: true, userId: user.id });
  } catch (err) {
    console.error('link-account fehlgeschlagen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Buchung manuell einer verbindlichen Anmeldung zuordnen (nur Vorstand). registrationId
// null/leer löst die Zuordnung wieder.
app.post('/api/bookings/:bedId/link-registration', async (req, res) => {
  const user = await getSession(req);
  if (!user || !isAdminUser(user)) return res.status(403).json({ error: 'Nur für den Vorstand' });
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  const { bedId } = req.params;
  const regId = typeof req.body?.registrationId === 'string' && req.body.registrationId.trim()
    ? req.body.registrationId.trim().slice(0, 100) : null;
  try {
    const r = await pool.query(
      "UPDATE bookings SET registration_id = $1 WHERE event_id = $2 AND bed_id = $3 AND status = 'booked' RETURNING bed_id",
      [regId, req.eventId, bedId]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Buchung nicht gefunden' });
    res.json({ success: true, registrationId: regId });
  } catch (err) {
    console.error('link-registration fehlgeschlagen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Account-Zuordnung wieder lösen (nur der zugeordnete Account oder der Vorstand).
app.post('/api/bookings/:bedId/unlink-account', async (req, res) => {
  const user = await getSession(req);
  if (!user) return res.status(401).json({ error: 'Bitte zuerst einloggen' });
  if (!req.eventId) return res.status(404).json({ error: 'Kein Event gefunden' });
  const { bedId } = req.params;
  try {
    const cur = await pool.query('SELECT user_id FROM bookings WHERE event_id = $1 AND bed_id = $2', [req.eventId, bedId]);
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Buchung nicht gefunden' });
    if (cur.rows[0].user_id && cur.rows[0].user_id !== user.id && !isAdminUser(user)) {
      return res.status(403).json({ error: 'Nur der zugeordnete Account oder der Vorstand kann die Zuordnung lösen' });
    }
    await pool.query('UPDATE bookings SET user_id = NULL WHERE event_id = $1 AND bed_id = $2', [req.eventId, bedId]);
    res.json({ success: true });
  } catch (err) {
    console.error('unlink-account fehlgeschlagen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== WARTELISTE ====================

app.get('/api/waitlist', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  try {
    const result = await pool.query('SELECT * FROM waitlist WHERE event_id = $1 ORDER BY created_at ASC', [req.eventId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler beim Abrufen der Warteliste:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

app.post('/api/waitlist', async (req, res) => {
  const { name, comment } = req.body;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }

  try {
    const result = await pool.query(`
      INSERT INTO waitlist (event_id, name, comment, created_at)
      VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
      RETURNING *
    `, [req.eventId, name.trim(), comment?.trim() || null]);
    
    res.json({ success: true, entry: result.rows[0] });
  } catch (err) {
    console.error('Fehler beim Hinzufügen zur Warteliste:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

app.delete('/api/waitlist/:id', async (req, res) => {
  const { id } = req.params;

  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  try {
    await pool.query('DELETE FROM waitlist WHERE id = $1 AND event_id = $2', [id, req.eventId]);
    res.json({ success: true, id });
  } catch (err) {
    console.error('Fehler beim Entfernen von der Warteliste:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// === SPIELE API ===

// BGG API Status Endpoint
app.get('/api/bgg/status', (req, res) => {
  res.json({ 
    configured: !!BGG_API_TOKEN,
    cacheSize: bggCache.size
  });
});

// BGG Suche (Server-side mit Caching gemäß BGG Richtlinien)
// Holt auch Thumbnails per Batch-Request für bessere UX
app.get('/api/bgg/search', async (req, res) => {
  const { query } = req.query;
  
  if (!query?.trim()) {
    return res.json([]);
  }
  
  if (!BGG_API_TOKEN) {
    console.log('BGG: Kein API Token konfiguriert');
    return res.json([]);
  }
  
  try {
    // WICHTIG: boardgamegeek.com OHNE www (gemäß BGG Richtlinien)
    const searchUrl = `https://boardgamegeek.com/xmlapi2/search?query=${encodeURIComponent(query)}&type=boardgame`;
    const xml = await getCachedOrFetch(searchUrl);
    
    // XML Parsing - Sammle IDs
    const items = [];
    const itemMatches = xml.match(/<item.*?<\/item>/gs) || [];
    
    for (const item of itemMatches.slice(0, 10)) { // Nur Top 10 für Performance
      const idMatch = item.match(/id="(\d+)"/);
      const nameMatch = item.match(/<name.*?value="([^"]+)"/);
      const yearMatch = item.match(/<yearpublished.*?value="(\d+)"/);
      
      if (idMatch && nameMatch) {
        items.push({
          bggId: parseInt(idMatch[1]),
          name: nameMatch[1],
          year: yearMatch ? parseInt(yearMatch[1]) : null,
          thumbnail: null // Wird gleich geholt
        });
      }
    }
    
    // Batch-Request für Thumbnails (max 10 IDs gleichzeitig)
    if (items.length > 0) {
      const ids = items.map(i => i.bggId).join(',');
      const detailUrl = `https://boardgamegeek.com/xmlapi2/thing?id=${ids}`;
      
      try {
        const detailXml = await getCachedOrFetch(detailUrl);
        
        // Thumbnails aus Detail-Response extrahieren
        const detailItems = detailXml.match(/<item.*?<\/item>/gs) || [];
        
        for (const detailItem of detailItems) {
          const idMatch = detailItem.match(/id="(\d+)"/);
          const thumbnailMatch = detailItem.match(/<thumbnail>([^<]+)<\/thumbnail>/);
          
          if (idMatch && thumbnailMatch) {
            const itemId = parseInt(idMatch[1]);
            const item = items.find(i => i.bggId === itemId);
            if (item) {
              item.thumbnail = thumbnailMatch[1];
            }
          }
        }
      } catch (detailErr) {
        console.log('BGG Thumbnail-Batch Fehler (nicht kritisch):', detailErr.message);
        // Weiter ohne Thumbnails
      }
    }
    
    console.log(`BGG Suche "${query}": ${items.length} Ergebnisse (mit Thumbnails)`);
    res.json(items);
  } catch (err) {
    console.error('BGG Suche Fehler:', err.message);
    res.json([]);
  }
});

// BGG Details abrufen (Server-side mit Caching)
app.get('/api/bgg/details/:id', async (req, res) => {
  const { id } = req.params;
  
  if (!BGG_API_TOKEN) {
    return res.status(503).json({ error: 'BGG API nicht konfiguriert' });
  }
  
  try {
    // WICHTIG: boardgamegeek.com OHNE www
    const detailUrl = `https://boardgamegeek.com/xmlapi2/thing?id=${id}`;
    const xml = await getCachedOrFetch(detailUrl);
    
    const nameMatch = xml.match(/<name type="primary".*?value="([^"]+)"/);
    const yearMatch = xml.match(/<yearpublished.*?value="(\d+)"/);
    const minPlayersMatch = xml.match(/<minplayers.*?value="(\d+)"/);
    const maxPlayersMatch = xml.match(/<maxplayers.*?value="(\d+)"/);
    const playtimeMatch = xml.match(/<playingtime.*?value="(\d+)"/);
    const minAgeMatch = xml.match(/<minage.*?value="(\d+)"/);
    const thumbnailMatch = xml.match(/<thumbnail>([^<]+)<\/thumbnail>/);
    const imageMatch = xml.match(/<image>([^<]+)<\/image>/);
    
    const result = {
      bggId: parseInt(id),
      name: nameMatch ? nameMatch[1] : 'Unbekannt',
      year: yearMatch ? parseInt(yearMatch[1]) : null,
      minPlayers: minPlayersMatch ? parseInt(minPlayersMatch[1]) : null,
      maxPlayers: maxPlayersMatch ? parseInt(maxPlayersMatch[1]) : null,
      playtime: playtimeMatch ? playtimeMatch[1] : null,
      minAge: minAgeMatch ? parseInt(minAgeMatch[1]) : null,
      thumbnail: thumbnailMatch ? thumbnailMatch[1] : null,
      image: imageMatch ? imageMatch[1] : null
    };
    
    console.log(`BGG Details für ${id}: ${result.name}`);
    res.json(result);
  } catch (err) {
    console.error('BGG Details Fehler:', err.message);
    res.status(500).json({ error: 'BGG Fehler' });
  }
});

// Alle Spiele laden (für aktuelles Event) - mit Interessen
app.get('/api/games', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  try {
    // Spiele laden
    const gamesResult = await pool.query('SELECT * FROM games WHERE event_id = $1 ORDER BY created_at DESC', [req.eventId]);
    
    // Interessen laden (aggregiert pro Spiel)
    const interestsResult = await pool.query(`
      SELECT game_id, array_agg(person_name ORDER BY created_at) as interested_players
      FROM game_interests 
      WHERE game_id IN (SELECT id FROM games WHERE event_id = $1)
      GROUP BY game_id
    `, [req.eventId]);
    
    // Map für schnellen Lookup
    const interestsMap = {};
    interestsResult.rows.forEach(row => {
      interestsMap[row.game_id] = row.interested_players || [];
    });
    
    // Spiele mit Interessen anreichern
    const games = gamesResult.rows.map(game => ({
      ...game,
      interested_players: interestsMap[game.id] || []
    }));
    
    res.json(games);
  } catch (err) {
    console.error('Fehler beim Laden der Spiele:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Spiel hinzufügen (mit BGG Daten)
app.post('/api/games', async (req, res) => {
  const { gameName, personName, type, bggId, bggThumbnail, bggImage, bggYear, bggMinPlayers, bggMaxPlayers, bggPlaytime, bggMinAge, bggDescription } = req.body;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!gameName?.trim() || !personName?.trim()) {
    return res.status(400).json({ error: 'Spielname und Name sind erforderlich' });
  }
  
  if (!['bring', 'wish'].includes(type)) {
    return res.status(400).json({ error: 'Ungültiger Typ' });
  }
  
  try {
    const result = await pool.query(
      `INSERT INTO games (event_id, game_name, person_name, type, bgg_id, bgg_thumbnail, bgg_image, bgg_year, bgg_min_players, bgg_max_players, bgg_playtime, bgg_min_age, bgg_description) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [req.eventId, gameName.trim(), personName.trim(), type, bggId || null, bggThumbnail || null, bggImage || null, bggYear || null, bggMinPlayers || null, bggMaxPlayers || null, bggPlaytime || null, bggMinAge || null, bggDescription || null]
    );
    res.json({ ...result.rows[0], interested_players: [] });
  } catch (err) {
    console.error('Fehler beim Hinzufügen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Spiel löschen
app.delete('/api/games/:id', async (req, res) => {
  const { id } = req.params;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  try {
    await pool.query('DELETE FROM games WHERE id = $1 AND event_id = $2', [id, req.eventId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler beim Löschen:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Wunsch erfüllen (markiert Wunsch UND erstellt "bring" Eintrag)
app.post('/api/games/:id/fulfill', async (req, res) => {
  const { id } = req.params;
  const { fulfilledBy } = req.body;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!fulfilledBy?.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // 1. Wunsch als erfüllt markieren
    const wishResult = await client.query(
      'UPDATE games SET fulfilled_by = $1 WHERE id = $2 AND event_id = $3 AND type = $4 RETURNING *',
      [fulfilledBy.trim(), id, req.eventId, 'wish']
    );
    
    if (wishResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Wunsch nicht gefunden' });
    }
    
    const wish = wishResult.rows[0];
    
    // 2. "Bring" Eintrag erstellen (mit gleichen Spieldaten)
    const bringResult = await client.query(
      `INSERT INTO games (event_id, game_name, person_name, type, bgg_id, bgg_thumbnail, bgg_image, bgg_year, bgg_min_players, bgg_max_players, bgg_playtime, bgg_min_age, bgg_description, fulfilled_by) 
       VALUES ($1, $2, $3, 'bring', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [req.eventId, wish.game_name, fulfilledBy.trim(), wish.bgg_id, wish.bgg_thumbnail, wish.bgg_image, wish.bgg_year, wish.bgg_min_players, wish.bgg_max_players, wish.bgg_playtime, wish.bgg_min_age, wish.bgg_description, id] // fulfilled_by speichert ID des Wunsches für Rückverfolgung
    );
    
    await client.query('COMMIT');
    res.json({ wish: { ...wishResult.rows[0], interested_players: [] }, bring: { ...bringResult.rows[0], interested_players: [] } });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Erfüllung zurücknehmen (entfernt fulfilled_by UND löscht "bring" Eintrag)
app.delete('/api/games/:id/fulfill', async (req, res) => {
  const { id } = req.params;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // 1. "Bring" Eintrag löschen (der die Wunsch-ID als fulfilled_by hat)
    await client.query(
      "DELETE FROM games WHERE event_id = $1 AND type = 'bring' AND fulfilled_by = $2",
      [req.eventId, id.toString()]
    );
    
    // 2. Wunsch als nicht erfüllt markieren
    await client.query('UPDATE games SET fulfilled_by = NULL WHERE id = $1 AND event_id = $2', [id, req.eventId]);
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// ==================== SPIELESAMMLUNG (PERSISTENT) ====================

// Spielesammlung eines Nutzers laden
app.get('/api/collection/:ownerName', async (req, res) => {
  const { ownerName } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM game_collections WHERE LOWER(owner_name) = LOWER($1) ORDER BY game_name ASC',
      [ownerName]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler beim Laden der Sammlung:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Alle Sammlungen laden (für Übersicht)
app.get('/api/collections', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT owner_name, COUNT(*) as game_count 
      FROM game_collections 
      GROUP BY owner_name 
      ORDER BY owner_name ASC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Spiel zur Sammlung hinzufügen
app.post('/api/collection', async (req, res) => {
  const { ownerName, bggId, gameName, bggThumbnail, bggImage, bggYear, bggMinPlayers, bggMaxPlayers, bggPlaytime } = req.body;
  
  if (!ownerName?.trim() || !bggId || !gameName?.trim()) {
    return res.status(400).json({ error: 'ownerName, bggId und gameName sind erforderlich' });
  }
  
  try {
    const result = await pool.query(
      `INSERT INTO game_collections (owner_name, bgg_id, game_name, bgg_thumbnail, bgg_image, bgg_year, bgg_min_players, bgg_max_players, bgg_playtime) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) 
       ON CONFLICT (owner_name, bgg_id) DO NOTHING
       RETURNING *`,
      [ownerName.trim(), bggId, gameName.trim(), bggThumbnail || null, bggImage || null, bggYear || null, bggMinPlayers || null, bggMaxPlayers || null, bggPlaytime || null]
    );
    res.json(result.rows[0] || { exists: true });
  } catch (err) {
    console.error('Fehler beim Hinzufügen zur Sammlung:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Spiel aus Sammlung entfernen
app.delete('/api/collection/:ownerName/:bggId', async (req, res) => {
  const { ownerName, bggId } = req.params;
  try {
    await pool.query(
      'DELETE FROM game_collections WHERE LOWER(owner_name) = LOWER($1) AND bgg_id = $2',
      [ownerName, bggId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler beim Entfernen aus Sammlung:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== SPIEL-INTERESSEN ("Ich spiel mit") ====================

// Interesse an Spiel bekunden
app.post('/api/games/:id/interest', async (req, res) => {
  const { id } = req.params;
  const { personName } = req.body;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  if (!personName?.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }
  
  try {
    // Prüfe ob Spiel zum Event gehört
    const gameCheck = await pool.query('SELECT id FROM games WHERE id = $1 AND event_id = $2', [id, req.eventId]);
    if (gameCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Spiel nicht gefunden' });
    }
    
    await pool.query(
      `INSERT INTO game_interests (game_id, person_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [id, personName.trim()]
    );
    
    // Aktualisierte Liste zurückgeben
    const interests = await pool.query(
      'SELECT person_name FROM game_interests WHERE game_id = $1 ORDER BY created_at',
      [id]
    );
    
    res.json({ interested_players: interests.rows.map(r => r.person_name) });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Interesse zurücknehmen
app.delete('/api/games/:id/interest', async (req, res) => {
  const { id } = req.params;
  const { personName } = req.body;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  if (!personName?.trim()) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }
  
  try {
    await pool.query(
      'DELETE FROM game_interests WHERE game_id = $1 AND person_name = $2',
      [id, personName.trim()]
    );
    
    // Aktualisierte Liste zurücknehmen
    const interests = await pool.query(
      'SELECT person_name FROM game_interests WHERE game_id = $1 ORDER BY created_at',
      [id]
    );
    
    res.json({ interested_players: interests.rows.map(r => r.person_name) });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== SPIELESAMMLUNG (PERSISTENT) ====================

// Spiel aus Sammlung zum Event hinzufügen
app.post('/api/collection/bring', async (req, res) => {
  const { ownerName, bggId } = req.body;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }

  if (!ownerName?.trim() || !bggId) {
    return res.status(400).json({ error: 'ownerName und bggId sind erforderlich' });
  }
  
  try {
    // Spiel aus Sammlung holen
    const collectionResult = await pool.query(
      'SELECT * FROM game_collections WHERE LOWER(owner_name) = LOWER($1) AND bgg_id = $2',
      [ownerName, bggId]
    );
    
    if (collectionResult.rows.length === 0) {
      return res.status(404).json({ error: 'Spiel nicht in Sammlung gefunden' });
    }
    
    const game = collectionResult.rows[0];
    
    // Zum Event hinzufügen
    const result = await pool.query(
      `INSERT INTO games (event_id, game_name, person_name, type, bgg_id, bgg_thumbnail, bgg_image, bgg_year, bgg_min_players, bgg_max_players, bgg_playtime) 
       VALUES ($1, $2, $3, 'bring', $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [req.eventId, game.game_name, ownerName.trim(), game.bgg_id, game.bgg_thumbnail, game.bgg_image, game.bgg_year, game.bgg_min_players, game.bgg_max_players, game.bgg_playtime]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== ESSENSPLANUNG API ====================

// ========== ADMIN: Mahlzeiten verwalten ==========

// Alle Mahlzeiten eines Events laden (mit Gerichten + Items)
app.get('/api/admin/events/:eventId/meals', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  
  try {
    const mealsResult = await pool.query(
      'SELECT * FROM meals WHERE event_id = $1 ORDER BY meal_date, meal_time, sort_order',
      [eventId]
    );
    
    const dishesResult = await pool.query(`
      SELECT d.* FROM dishes d
      INNER JOIN meals m ON d.meal_id = m.id
      WHERE m.event_id = $1
      ORDER BY d.meal_id, d.sort_order
    `, [eventId]);
    
    const itemsResult = await pool.query(`
      SELECT mi.* FROM meal_items mi
      INNER JOIN meals m ON mi.meal_id = m.id
      WHERE m.event_id = $1
      ORDER BY mi.meal_id, mi.sort_order
    `, [eventId]);
    
    // Gerichte und Items den Mahlzeiten zuordnen
    const meals = mealsResult.rows.map(meal => ({
      ...meal,
      dishes: meal.meal_type === 'meal' ? dishesResult.rows.filter(d => d.meal_id === meal.id) : [],
      items: (meal.meal_type === 'grill' || meal.meal_type === 'breakfast') ? itemsResult.rows.filter(i => i.meal_id === meal.id) : []
    }));
    
    res.json(meals);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Mahlzeit erstellen
app.post('/api/admin/meals', adminAuth, async (req, res) => {
  const { eventId, name, mealDate, mealTime, description, sortOrder, mealType } = req.body;
  
  if (!eventId || !name?.trim() || !mealDate || !mealTime) {
    return res.status(400).json({ error: 'eventId, name, mealDate und mealTime sind erforderlich' });
  }
  
  const validTypes = ['meal', 'grill', 'breakfast'];
  const type = validTypes.includes(mealType) ? mealType : 'meal';
  
  try {
    const result = await pool.query(
      `INSERT INTO meals (event_id, name, meal_date, meal_time, description, sort_order, meal_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [eventId, name.trim(), mealDate, mealTime, description || null, sortOrder || 0, type]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Mahlzeit bearbeiten
app.put('/api/admin/meals/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, mealDate, mealTime, description, sortOrder, mealType } = req.body;
  
  const validTypes = ['meal', 'grill', 'breakfast'];
  const type = validTypes.includes(mealType) ? mealType : 'meal';
  
  try {
    const result = await pool.query(
      `UPDATE meals SET name = $1, meal_date = $2, meal_time = $3, description = $4, sort_order = $5, meal_type = $6
       WHERE id = $7 RETURNING *`,
      [name, mealDate, mealTime, description || null, sortOrder || 0, type, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Mahlzeit löschen
app.delete('/api/admin/meals/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  
  try {
    await pool.query('DELETE FROM meals WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Mahlzeiten automatisch generieren basierend auf Event-Daten
app.post('/api/admin/events/:eventId/meals/generate', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  
  try {
    // Event-Daten laden
    const eventResult = await pool.query('SELECT * FROM events WHERE id = $1', [eventId]);
    if (eventResult.rows.length === 0) {
      return res.status(404).json({ error: 'Event nicht gefunden' });
    }
    
    const event = eventResult.rows[0];
    const startDate = new Date(event.start_date);
    const endDate = new Date(event.end_date);
    
    // Prüfe ob bereits Mahlzeiten existieren
    const existingMeals = await pool.query('SELECT COUNT(*) as count FROM meals WHERE event_id = $1', [eventId]);
    if (parseInt(existingMeals.rows[0].count) > 0) {
      return res.status(400).json({ error: 'Mahlzeiten existieren bereits für dieses Event' });
    }
    
    const mealsToCreate = [];
    let sortOrder = 0;
    
    // Alle Tage durchgehen
    for (let date = new Date(startDate); date <= endDate; date.setDate(date.getDate() + 1)) {
      const dateStr = date.toISOString().split('T')[0];
      const isFirstDay = date.getTime() === startDate.getTime();
      const isLastDay = date.getTime() === endDate.getTime();
      
      // Frühstück (außer am ersten Tag)
      if (!isFirstDay) {
        mealsToCreate.push({
          name: 'Frühstück',
          date: dateStr,
          time: '09:00',
          description: null,
          mealType: 'breakfast',  // 🥐 Frühstück ist immer breakfast
          sortOrder: sortOrder++
        });
      }
      
      // Abendessen (außer am letzten Tag)
      if (!isLastDay) {
        mealsToCreate.push({
          name: 'Abendessen',
          date: dateStr,
          time: '19:00',
          description: null,
          mealType: 'meal',  // 🍽️ Abendessen ist erstmal 'meal', kann später zu 'grill' geändert werden
          sortOrder: sortOrder++
        });
      }
    }
    
    // Mahlzeiten in DB einfügen
    for (const meal of mealsToCreate) {
      await pool.query(
        `INSERT INTO meals (event_id, name, meal_date, meal_time, description, meal_type, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [eventId, meal.name, meal.date, meal.time, meal.description, meal.mealType, meal.sortOrder]
      );
    }
    
    res.json({ success: true, count: mealsToCreate.length });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== ADMIN: Gerichte verwalten ==========

// Gericht zu Mahlzeit hinzufügen
app.post('/api/admin/meals/:mealId/dishes', adminAuth, async (req, res) => {
  const { mealId } = req.params;
  const { name, description, dietType, allergies, sortOrder } = req.body;
  
  if (!name?.trim()) {
    return res.status(400).json({ error: 'name ist erforderlich' });
  }
  
  try {
    const result = await pool.query(
      `INSERT INTO dishes (meal_id, name, description, diet_type, allergies, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [mealId, name.trim(), description || null, dietType || null, allergies || null, sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Gericht bearbeiten
app.put('/api/admin/dishes/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, description, dietType, allergies, sortOrder } = req.body;
  
  try {
    const result = await pool.query(
      `UPDATE dishes SET name = $1, description = $2, diet_type = $3, allergies = $4, sort_order = $5
       WHERE id = $6 RETURNING *`,
      [name, description || null, dietType || null, allergies || null, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Gericht löschen
app.delete('/api/admin/dishes/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  
  try {
    await pool.query('DELETE FROM dishes WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== ADMIN: Einkaufsliste / Report ==========

// Einkaufsliste für Event generieren
app.get('/api/admin/events/:eventId/meals/report', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  
  try {
    // 1. Alle Mahlzeiten des Events laden
    const mealsResult = await pool.query(
      `SELECT id, name, meal_date, meal_time, meal_type, description
       FROM meals
       WHERE event_id = $1
       ORDER BY meal_date, meal_time, sort_order`,
      [eventId]
    );
    
    // 2. Dishes mit Selections für alle 'meal' Mahlzeiten
    const dishesResult = await pool.query(`
      SELECT 
        d.meal_id,
        d.id as dish_id,
        d.name as dish_name,
        d.diet_type,
        d.sort_order,
        COUNT(ms.id) FILTER (WHERE ms.is_child_portion = false OR ms.is_child_portion IS NULL) as adult_count,
        COUNT(ms.id) FILTER (WHERE ms.is_child_portion = true) as child_count,
        array_agg(ms.person_name ORDER BY ms.person_name) FILTER (WHERE ms.is_child_portion = false OR ms.is_child_portion IS NULL) as adults,
        array_agg(ms.person_name ORDER BY ms.person_name) FILTER (WHERE ms.is_child_portion = true) as children
      FROM dishes d
      INNER JOIN meals m ON d.meal_id = m.id
      LEFT JOIN meal_selections ms ON ms.dish_id = d.id
      WHERE m.event_id = $1
      GROUP BY d.id, d.meal_id, d.name, d.diet_type, d.sort_order
      ORDER BY d.meal_id, d.sort_order
    `, [eventId]);
    
    // 3. Items mit Selections für alle 'grill'/'breakfast' Mahlzeiten
    const itemsResult = await pool.query(`
      SELECT 
        mi.meal_id,
        mi.id as item_id,
        mi.name as item_name,
        mi.item_type,
        mi.unit,
        mi.emoji,
        mi.sort_order,
        COALESCE(SUM(mis.quantity), 0)::int as total_quantity,
        COUNT(mis.id) as selection_count,
        COALESCE(
          json_agg(
            json_build_object(
              'person_name', mis.person_name,
              'quantity', mis.quantity,
              'notes', mis.notes
            ) ORDER BY mis.person_name
          ) FILTER (WHERE mis.id IS NOT NULL),
          '[]'::json
        ) as selections
      FROM meal_items mi
      INNER JOIN meals m ON mi.meal_id = m.id
      LEFT JOIN meal_item_selections mis ON mis.meal_item_id = mi.id
      WHERE m.event_id = $1
      GROUP BY mi.id, mi.meal_id, mi.name, mi.item_type, mi.unit, mi.emoji, mi.sort_order
      ORDER BY mi.meal_id, mi.sort_order
    `, [eventId]);
    
    // 4. Daten pro Mahlzeit zusammenführen
    const report = mealsResult.rows.map(meal => ({
      meal_id: meal.id,
      meal_name: meal.name,
      meal_date: meal.meal_date,
      meal_time: meal.meal_time,
      meal_type: meal.meal_type,
      description: meal.description,
      dishes: dishesResult.rows
        .filter(d => d.meal_id === meal.id)
        .map(d => ({
          dish_id: d.dish_id,
          dish_name: d.dish_name,
          diet_type: d.diet_type,
          adult_count: parseInt(d.adult_count) || 0,
          child_count: parseInt(d.child_count) || 0,
          adults: d.adults || [],
          children: d.children || [],
        })),
      items: itemsResult.rows
        .filter(i => i.meal_id === meal.id)
        .map(i => ({
          item_id: i.item_id,
          item_name: i.item_name,
          item_type: i.item_type,
          unit: i.unit,
          emoji: i.emoji,
          total_quantity: i.total_quantity,
          selection_count: parseInt(i.selection_count) || 0,
          selections: i.selections || [],
        })),
    }));
    
    res.json(report);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== USER: Mahlzeiten ansehen ==========

// Alle Mahlzeiten für aktuelles Event (mit Gerichten + Items)
app.get('/api/meals', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  try {
    const mealsResult = await pool.query(
      'SELECT * FROM meals WHERE event_id = $1 ORDER BY meal_date, meal_time, sort_order',
      [req.eventId]
    );
    
    const dishesResult = await pool.query(`
      SELECT d.* FROM dishes d
      INNER JOIN meals m ON d.meal_id = m.id
      WHERE m.event_id = $1
      ORDER BY d.meal_id, d.sort_order
    `, [req.eventId]);
    
    const itemsResult = await pool.query(`
      SELECT mi.* FROM meal_items mi
      INNER JOIN meals m ON mi.meal_id = m.id
      WHERE m.event_id = $1
      ORDER BY mi.meal_id, mi.sort_order
    `, [req.eventId]);
    
    // Gerichte und Items den Mahlzeiten zuordnen
    const meals = mealsResult.rows.map(meal => ({
      ...meal,
      dishes: meal.meal_type === 'meal' ? dishesResult.rows.filter(d => d.meal_id === meal.id) : [],
      items: (meal.meal_type === 'grill' || meal.meal_type === 'breakfast') ? itemsResult.rows.filter(i => i.meal_id === meal.id) : []
    }));
    
    res.json(meals);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== USER: Gerichte-Auswahl ==========

// Auswahl einer Person laden
app.get('/api/meals/selections/:personName', async (req, res) => {
  const { personName } = req.params;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  try {
    const result = await pool.query(
      'SELECT * FROM meal_selections WHERE event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [req.eventId, personName]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Auswahl speichern (für eine Person)
app.post('/api/meals/selections', async (req, res) => {
  const { personName, selections } = req.body; // selections = [{ dishId, notes, isChildPortion }]
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  if (!personName?.trim() || !Array.isArray(selections)) {
    return res.status(400).json({ error: 'personName und selections sind erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Alte Auswahlen löschen
    await client.query(
      'DELETE FROM meal_selections WHERE event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [req.eventId, personName.trim()]
    );
    
    // Neue Auswahlen einfügen
    for (const selection of selections) {
      await client.query(
        `INSERT INTO meal_selections (event_id, dish_id, person_name, notes, is_child_portion)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.eventId, selection.dishId, personName.trim(), selection.notes || null, selection.isChildPortion || false]
      );
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Essensauswahl löschen (für eine Person)
app.delete('/api/meals/selections/:personName', async (req, res) => {
  const { personName } = req.params;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  if (!personName?.trim()) {
    return res.status(400).json({ error: 'personName ist erforderlich' });
  }
  
  try {
    await pool.query(
      'DELETE FROM meal_selections WHERE event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [req.eventId, personName.trim()]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== MEAL ITEM SELECTIONS (Grill & Frühstück mit Mengen) ==========

// User: Item-Auswahl speichern
app.post('/api/meals/item-selections', async (req, res) => {
  const { personName, itemSelections } = req.body; // itemSelections = [{ itemId, quantity, notes }]
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  if (!personName?.trim() || !Array.isArray(itemSelections)) {
    return res.status(400).json({ error: 'personName und itemSelections sind erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Hole alle meal_item_ids für dieses Event
    const itemIdsResult = await client.query(
      `SELECT mi.id FROM meal_items mi
       JOIN meals m ON mi.meal_id = m.id
       WHERE m.event_id = $1`,
      [req.eventId]
    );
    const validItemIds = new Set(itemIdsResult.rows.map(row => row.id));
    
    // Lösche alte Auswahlen für diesen User bei diesem Event
    await client.query(
      `DELETE FROM meal_item_selections 
       WHERE event_id = $1 AND LOWER(person_name) = LOWER($2)`,
      [req.eventId, personName.trim()]
    );
    
    // Neue Auswahlen einfügen (nur wenn quantity > 0 und itemId valide)
    for (const selection of itemSelections) {
      if (selection.quantity > 0 && validItemIds.has(selection.itemId)) {
        await client.query(
          `INSERT INTO meal_item_selections (event_id, meal_item_id, person_name, quantity, notes)
           VALUES ($1, $2, $3, $4, $5)`,
          [req.eventId, selection.itemId, personName.trim(), selection.quantity, selection.notes || null]
        );
      }
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// User: Item-Auswahl für Person laden
app.get('/api/meals/item-selections/:personName', async (req, res) => {
  const { personName } = req.params;
  
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  
  try {
    const result = await pool.query(
      `SELECT mis.* FROM meal_item_selections mis
       WHERE mis.event_id = $1 AND LOWER(mis.person_name) = LOWER($2)`,
      [req.eventId, personName.trim()]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== ITEM TEMPLATES API ====================

// Mahlzeiten für ein Event laden (für Admin-UI)
app.get('/api/admin/events/:eventId/meals', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  try {
    // Mahlzeiten laden
    const mealsResult = await pool.query(
      'SELECT * FROM meals WHERE event_id = $1 ORDER BY date, id',
      [eventId]
    );
    
    // Für jede Mahlzeit Items und Dishes laden
    const meals = [];
    for (const meal of mealsResult.rows) {
      const itemsResult = await pool.query(
        'SELECT * FROM meal_items WHERE meal_id = $1 ORDER BY sort_order',
        [meal.id]
      );
      
      const dishesResult = await pool.query(
        'SELECT * FROM meal_dishes WHERE meal_id = $1 ORDER BY id',
        [meal.id]
      );
      
      meals.push({
        ...meal,
        items: itemsResult.rows,
        dishes: dishesResult.rows
      });
    }
    
    res.json(meals);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Alle Templates laden
app.get('/api/admin/item-templates', adminAuth, async (req, res) => {
  try {
    const templatesResult = await pool.query(
      'SELECT * FROM item_templates ORDER BY template_type, name'
    );
    
    // Gruppiere nach template_type
    const templatesByType = { breakfast: [], grill: [] };
    
    for (const template of templatesResult.rows) {
      const itemsResult = await pool.query(
        'SELECT * FROM item_template_items WHERE template_id = $1 ORDER BY sort_order',
        [template.id]
      );
      
      const fullTemplate = {
        ...template,
        items: itemsResult.rows
      };
      
      if (template.template_type === 'breakfast') {
        templatesByType.breakfast.push(fullTemplate);
      } else if (template.template_type === 'grill') {
        templatesByType.grill.push(fullTemplate);
      }
    }
    
    res.json(templatesByType);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Template erstellen
app.post('/api/admin/item-templates', adminAuth, async (req, res) => {
  const { name, description, templateType, items } = req.body;
  
  if (!name?.trim() || !templateType || !['grill', 'breakfast'].includes(templateType)) {
    return res.status(400).json({ error: 'name und templateType sind erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Template erstellen
    const templateResult = await client.query(
      `INSERT INTO item_templates (name, description, template_type)
       VALUES ($1, $2, $3) RETURNING *`,
      [name.trim(), description || null, templateType]
    );
    const templateId = templateResult.rows[0].id;
    
    // Items hinzufügen
    const itemsToReturn = [];
    if (items && Array.isArray(items)) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const itemResult = await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [templateId, item.name, item.itemType || null, item.unit || 'pieces', item.emoji || null, item.sortOrder || i]
        );
        itemsToReturn.push(itemResult.rows[0]);
      }
    }
    
    await client.query('COMMIT');
    res.json({ ...templateResult.rows[0], items: itemsToReturn });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Template bearbeiten
app.put('/api/admin/item-templates/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, description, templateType, items } = req.body;
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Template updaten
    const templateResult = await client.query(
      `UPDATE item_templates SET name = $1, description = $2, template_type = $3
       WHERE id = $4 RETURNING *`,
      [name, description || null, templateType, id]
    );
    
    if (templateResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Template nicht gefunden' });
    }
    
    // Alte Items löschen
    await client.query('DELETE FROM item_template_items WHERE template_id = $1', [id]);
    
    // Neue Items hinzufügen
    const itemsToReturn = [];
    if (items && Array.isArray(items)) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const itemResult = await client.query(
          `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [id, item.name, item.itemType || null, item.unit || 'pieces', item.emoji || null, item.sortOrder || i]
        );
        itemsToReturn.push(itemResult.rows[0]);
      }
    }
    
    await client.query('COMMIT');
    res.json({ ...templateResult.rows[0], items: itemsToReturn });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// Template löschen
app.delete('/api/admin/item-templates/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM item_templates WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Templates zurücksetzen (auf deutsche Standardvorlagen)
app.post('/api/admin/item-templates/reset', adminAuth, async (req, res) => {
  try {
    console.log('🔄 Setze Templates zurück...');
    
    // Lösche ALLE Templates (CASCADE löscht auch die Items)
    await pool.query('TRUNCATE TABLE item_template_items CASCADE');
    await pool.query('TRUNCATE TABLE item_templates CASCADE');
    
    console.log('✅ Alte Templates gelöscht');
    
    // Grill-Standard Template
    const grillResult = await pool.query(
      `INSERT INTO item_templates (name, description, template_type)
       VALUES ($1, $2, $3) RETURNING id`,
      ['Grill-Standard', 'Standard-Layout für Grill-Events', 'grill']
    );
    const grillId = grillResult.rows[0].id;
    console.log('✅ Grill-Template erstellt:', grillId);
    
    // Grill Items einfügen
    const grillItems = [
      { name: 'Nürnberger Würstchen', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 1 },
      { name: 'Thüringer Würstchen Grob', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 2 },
      { name: 'Thüringer Würstchen Fein', item_type: 'Fleisch', unit: 'pieces', emoji: '🌭', sort_order: 3 },
      { name: 'Schweinenackensteak', item_type: 'Fleisch', unit: 'pieces', emoji: '🥩', sort_order: 4 },
      { name: 'Hähnchenbrust', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 5 },
      { name: 'Grillfackel', item_type: 'Fleisch', unit: 'pieces', emoji: '🔥', sort_order: 6 },
      { name: 'Hähnchenflügel', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 7 },
      { name: 'Hähnchenkeule', item_type: 'Fleisch', unit: 'pieces', emoji: '🍗', sort_order: 8 },
      { name: 'Grillkäse', item_type: 'Vegetarisch', unit: 'pieces', emoji: '🧀', sort_order: 9 },
      { name: 'Würstchen vegan', item_type: 'Vegan', unit: 'pieces', emoji: '🌭', sort_order: 10 },
      { name: 'Grillgemüse', item_type: 'Gemüse', unit: 'kg', emoji: '🌽', sort_order: 11 },
      { name: 'Nudelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🍝', sort_order: 12 },
      { name: 'Kartoffelsalat', item_type: 'Beilage', unit: 'boolean', emoji: '🥔', sort_order: 13 },
      { name: 'Baguette Knoblauch', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 14 },
      { name: 'Baguette Kräuter', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 15 },
      { name: 'Ketchup', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 16 },
      { name: 'Senf', item_type: 'Saucen', unit: 'ml', emoji: '🥫', sort_order: 17 },
      { name: 'Grillkohle', item_type: 'Sonstiges', unit: 'kg', emoji: '🪵', sort_order: 18 },
      { name: 'Grillanzünder', item_type: 'Sonstiges', unit: 'pieces', emoji: '🔥', sort_order: 19 }
    ];
    
    for (const item of grillItems) {
      await pool.query(
        `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [grillId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
      );
    }
    console.log(`✅ ${grillItems.length} Grill-Items eingefügt`);
    
    // Frühstück-Standard Template
    const breakfastResult = await pool.query(
      `INSERT INTO item_templates (name, description, template_type)
       VALUES ($1, $2, $3) RETURNING id`,
      ['Frühstück-Standard', 'Standard-Layout für Frühstück', 'breakfast']
    );
    const breakfastId = breakfastResult.rows[0].id;
    console.log('✅ Frühstück-Template erstellt:', breakfastId);
    
    // Frühstück Items einfügen
    const breakfastItems = [
      { name: 'Brötchen', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 1 },
      { name: 'Brötchen Mehrkorn', item_type: 'Backwaren', unit: 'pieces', emoji: '🥖', sort_order: 2 },
      { name: 'Wurst Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 3 },
      { name: 'Wurst Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🥓', sort_order: 4 },
      { name: 'Käse Normal', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 5 },
      { name: 'Käse Vegan', item_type: 'Wurst & Käse', unit: 'g', emoji: '🧀', sort_order: 6 },
      { name: 'Müsli', item_type: 'Sonstiges', unit: 'g', emoji: '🥣', sort_order: 7 },
      { name: 'Yoghurt', item_type: 'Sonstiges', unit: 'g', emoji: '🥛', sort_order: 8 },
      { name: 'Milch', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 9 },
      { name: 'Haferdrink', item_type: 'Getränke', unit: 'l', emoji: '🥛', sort_order: 10 },
      { name: 'Nutella', item_type: 'Aufstriche', unit: 'g', emoji: '🍫', sort_order: 11 },
      { name: 'Hummus', item_type: 'Aufstriche', unit: 'g', emoji: '🫘', sort_order: 12 },
      { name: 'Vegiaufstrich', item_type: 'Aufstriche', unit: 'g', emoji: '🥬', sort_order: 13 },
      { name: 'Rührei ala Tim ohne Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 14 },
      { name: 'Rührei ala Tim mit Speck', item_type: 'Sonstiges', unit: 'boolean', emoji: '🍳', sort_order: 15 },
      { name: 'Marmelade Erdbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🍓', sort_order: 16 },
      { name: 'Marmelade Aprikose', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 17 },
      { name: 'Marmelade Pfirsich', item_type: 'Aufstriche', unit: 'g', emoji: '🍑', sort_order: 18 },
      { name: 'Marmelade Himbeere', item_type: 'Aufstriche', unit: 'g', emoji: '🫐', sort_order: 19 },
      { name: 'Kaffee', item_type: 'Getränke', unit: 'l', emoji: '☕', sort_order: 20 },
      { name: 'Tee', item_type: 'Getränke', unit: 'l', emoji: '🍵', sort_order: 21 },
      { name: 'Orangensaft', item_type: 'Getränke', unit: 'l', emoji: '🧃', sort_order: 22 },
      { name: 'Sonstiges', item_type: 'Sonstiges', unit: 'pieces', emoji: '📦', sort_order: 23 }
    ];
    
    for (const item of breakfastItems) {
      await pool.query(
        `INSERT INTO item_template_items (template_id, name, item_type, unit, emoji, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [breakfastId, item.name, item.item_type, item.unit, item.emoji, item.sort_order]
      );
    }
    console.log(`✅ ${breakfastItems.length} Frühstück-Items eingefügt`);
    
    res.json({ 
      success: true, 
      message: '✅ Deutsche Templates erfolgreich eingefügt!',
      grill: grillItems.length,
      breakfast: breakfastItems.length
    });
  } catch (err) {
    console.error('❌ Reset Fehler:', err.message);
    console.error(err);
    res.status(500).json({ error: 'Datenbankfehler: ' + err.message });
  }
});

// Template auf Mahlzeit anwenden
app.post('/api/admin/meals/:mealId/apply-template/:templateId', adminAuth, async (req, res) => {
  const { mealId, templateId } = req.params;
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Prüfe ob Mahlzeit existiert und den richtigen Typ hat
    const mealResult = await client.query(
      'SELECT * FROM meals WHERE id = $1',
      [mealId]
    );
    
    if (mealResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Mahlzeit nicht gefunden' });
    }
    
    const meal = mealResult.rows[0];
    if (meal.meal_type !== 'grill' && meal.meal_type !== 'breakfast') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Mahlzeit muss Typ "grill" oder "breakfast" haben' });
    }
    
    // Template laden
    const templateResult = await client.query(
      'SELECT * FROM item_templates WHERE id = $1',
      [templateId]
    );
    
    if (templateResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Template nicht gefunden' });
    }
    
    // Template-Items laden
    const templateItemsResult = await client.query(
      'SELECT * FROM item_template_items WHERE template_id = $1 ORDER BY sort_order',
      [templateId]
    );
    
    // Items zur Mahlzeit hinzufügen
    const createdItems = [];
    for (const templateItem of templateItemsResult.rows) {
      const itemResult = await client.query(
        `INSERT INTO meal_items (meal_id, name, item_type, unit, emoji, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [mealId, templateItem.name, templateItem.item_type, templateItem.unit, templateItem.emoji, templateItem.sort_order]
      );
      createdItems.push(itemResult.rows[0]);
    }
    
    await client.query('COMMIT');
    res.json({ success: true, itemsCreated: createdItems.length, items: createdItems });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// ==================== ALT: GRILL-SYSTEM APIS ====================

// Admin: Alle Grill-Events für ein Event
app.get('/api/admin/events/:eventId/grill-events', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM grill_events WHERE event_id = $1 ORDER BY grill_date, grill_time',
      [eventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Grill-Event anlegen
app.post('/api/admin/grill-events', adminAuth, async (req, res) => {
  const { eventId, title, grillDate, grillTime, description, sortOrder } = req.body;
  if (!eventId || !title || !grillDate || !grillTime) {
    return res.status(400).json({ error: 'eventId, title, grillDate und grillTime sind erforderlich' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO grill_events (event_id, title, grill_date, grill_time, description, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [eventId, title, grillDate, grillTime, description || null, sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== ADMIN: Meal Items (für Grill & Frühstück) ==========

// Items für eine Mahlzeit laden
app.get('/api/admin/meals/:mealId/items', adminAuth, async (req, res) => {
  const { mealId } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM meal_items WHERE meal_id = $1 ORDER BY sort_order',
      [mealId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Item zu Mahlzeit hinzufügen
app.post('/api/admin/meals/:mealId/items', adminAuth, async (req, res) => {
  const { mealId } = req.params;
  const { name, itemType, unit, emoji, sortOrder } = req.body;
  
  if (!name?.trim()) {
    return res.status(400).json({ error: 'name ist erforderlich' });
  }
  
  try {
    const result = await pool.query(
      `INSERT INTO meal_items (meal_id, name, item_type, unit, emoji, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [mealId, name.trim(), itemType || null, unit || 'pieces', emoji || null, sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Item bearbeiten
app.put('/api/admin/meal-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, itemType, unit, emoji, sortOrder } = req.body;
  
  try {
    const result = await pool.query(
      `UPDATE meal_items SET name = $1, item_type = $2, unit = $3, emoji = $4, sort_order = $5
       WHERE id = $6 RETURNING *`,
      [name, itemType || null, unit || 'pieces', emoji || null, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Item löschen
app.delete('/api/admin/meal-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM meal_items WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== ITEM-VORLAGEN ==========

// Item-Vorlagen abrufen (aus DB)
app.get('/api/admin/item-templates', adminAuth, async (req, res) => {
  try {
    const templatesResult = await pool.query(
      'SELECT * FROM item_templates ORDER BY template_type, name'
    );
    
    // Für jedes Template die Items laden
    const templates = [];
    for (const template of templatesResult.rows) {
      const itemsResult = await pool.query(
        'SELECT * FROM item_template_items WHERE template_id = $1 ORDER BY sort_order',
        [template.id]
      );
      templates.push({
        ...template,
        items: itemsResult.rows
      });
    }
    
    res.json(templates);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Report für Grill/Frühstück (Mengenauswertung)
app.get('/api/admin/meals/:mealId/items/report', adminAuth, async (req, res) => {
  const { mealId } = req.params;
  try {
    const result = await pool.query(`
      SELECT 
        mi.id as item_id,
        mi.name as item_name,
        mi.item_type,
        mi.unit,
        COALESCE(SUM(mis.quantity), 0) as total_quantity,
        COUNT(mis.id) as selection_count,
        array_agg(mis.person_name || ': ' || mis.quantity ORDER BY mis.person_name) FILTER (WHERE mis.id IS NOT NULL) as selections
      FROM meal_items mi
      LEFT JOIN meal_item_selections mis ON mis.meal_item_id = mi.id
      WHERE mi.meal_id = $1
      GROUP BY mi.id, mi.name, mi.item_type, mi.unit
      ORDER BY mi.sort_order
    `, [mealId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ========== ALT: Grill-APIs (werden entfernt) ==========

// Admin: Grill-Event bearbeiten
app.put('/api/admin/grill-events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { title, grillDate, grillTime, description, sortOrder } = req.body;
  try {
    const result = await pool.query(
      `UPDATE grill_events SET title = $1, grill_date = $2, grill_time = $3, description = $4, sort_order = $5
       WHERE id = $6 RETURNING *`,
      [title, grillDate, grillTime, description || null, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Grill-Event löschen
app.delete('/api/admin/grill-events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM grill_events WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Alle Items für ein Grill-Event
app.get('/api/admin/grill-events/:grillEventId/items', adminAuth, async (req, res) => {
  const { grillEventId } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM grill_items WHERE grill_event_id = $1 ORDER BY sort_order, name',
      [grillEventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item hinzufügen
app.post('/api/admin/grill-events/:grillEventId/items', adminAuth, async (req, res) => {
  const { grillEventId } = req.params;
  const { name, itemType, unit, sortOrder } = req.body;
  if (!name) {
    return res.status(400).json({ error: 'name ist erforderlich' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO grill_items (grill_event_id, name, item_type, unit, sort_order)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [grillEventId, name, itemType || 'meat', unit || 'pieces', sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item bearbeiten
app.put('/api/admin/grill-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, itemType, unit, sortOrder } = req.body;
  try {
    const result = await pool.query(
      `UPDATE grill_items SET name = $1, item_type = $2, unit = $3, sort_order = $4
       WHERE id = $5 RETURNING *`,
      [name, itemType, unit, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item löschen
app.delete('/api/admin/grill-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM grill_items WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Report/Einkaufsliste
app.get('/api/admin/grill-events/:grillEventId/report', adminAuth, async (req, res) => {
  const { grillEventId } = req.params;
  try {
    const result = await pool.query(`
      SELECT 
        gi.id, gi.name, gi.item_type, gi.unit,
        COALESCE(SUM(gs.quantity), 0) as total_quantity,
        json_agg(json_build_object('personName', gs.person_name, 'quantity', gs.quantity, 'notes', gs.notes) 
                 ORDER BY gs.person_name) FILTER (WHERE gs.person_name IS NOT NULL) as selections
      FROM grill_items gi
      LEFT JOIN grill_selections gs ON gi.id = gs.grill_item_id
      WHERE gi.grill_event_id = $1
      GROUP BY gi.id, gi.name, gi.item_type, gi.unit
      ORDER BY gi.sort_order, gi.name
    `, [grillEventId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Alle Grill-Events
app.get('/api/grill-events', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  try {
    const events = await pool.query(
      'SELECT * FROM grill_events WHERE event_id = $1 ORDER BY grill_date, grill_time',
      [req.eventId]
    );
    
    // Für jedes Grill-Event die Items laden
    for (const event of events.rows) {
      const items = await pool.query(
        'SELECT * FROM grill_items WHERE grill_event_id = $1 ORDER BY sort_order, name',
        [event.id]
      );
      event.items = items.rows;
    }
    
    res.json(events.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Auswahl für eine Person abrufen
app.get('/api/grill-selections/:personName', async (req, res) => {
  const { personName } = req.params;
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  try {
    const result = await pool.query(`
      SELECT gs.*, ge.id as grill_event_id
      FROM grill_selections gs
      JOIN grill_events ge ON gs.grill_event_id = ge.id
      WHERE ge.event_id = $1 AND LOWER(gs.person_name) = LOWER($2)
    `, [req.eventId, personName]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Auswahl speichern
app.post('/api/grill-selections', async (req, res) => {
  const { personName, grillEventId, selections } = req.body; // selections = [{ itemId, quantity, notes }]
  if (!personName?.trim() || !grillEventId || !Array.isArray(selections)) {
    return res.status(400).json({ error: 'personName, grillEventId und selections sind erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Alte Auswahlen für dieses Grill-Event löschen
    await client.query(
      'DELETE FROM grill_selections WHERE grill_event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [grillEventId, personName.trim()]
    );
    
    // Neue Auswahlen einfügen (nur wenn quantity > 0)
    for (const selection of selections) {
      if (selection.quantity > 0) {
        await client.query(
          `INSERT INTO grill_selections (grill_event_id, grill_item_id, person_name, quantity, notes)
           VALUES ($1, $2, $3, $4, $5)`,
          [grillEventId, selection.itemId, personName.trim(), selection.quantity, selection.notes || null]
        );
      }
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// User: Auswahl löschen
app.delete('/api/grill-selections/:personName/:grillEventId', async (req, res) => {
  const { personName, grillEventId } = req.params;
  try {
    await pool.query(
      'DELETE FROM grill_selections WHERE grill_event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [grillEventId, personName]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// ==================== FRÜHSTÜCK-SYSTEM APIS ====================

// Admin: Alle Frühstück-Events für ein Event
app.get('/api/admin/events/:eventId/breakfast-events', adminAuth, async (req, res) => {
  const { eventId } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM breakfast_events WHERE event_id = $1 ORDER BY breakfast_date, breakfast_time',
      [eventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Frühstück-Event anlegen
app.post('/api/admin/breakfast-events', adminAuth, async (req, res) => {
  const { eventId, title, breakfastDate, breakfastTime, description, sortOrder } = req.body;
  if (!eventId || !title || !breakfastDate || !breakfastTime) {
    return res.status(400).json({ error: 'eventId, title, breakfastDate und breakfastTime sind erforderlich' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO breakfast_events (event_id, title, breakfast_date, breakfast_time, description, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [eventId, title, breakfastDate, breakfastTime, description || null, sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Frühstück-Event bearbeiten
app.put('/api/admin/breakfast-events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { title, breakfastDate, breakfastTime, description, sortOrder } = req.body;
  try {
    const result = await pool.query(
      `UPDATE breakfast_events SET title = $1, breakfast_date = $2, breakfast_time = $3, description = $4, sort_order = $5
       WHERE id = $6 RETURNING *`,
      [title, breakfastDate, breakfastTime, description || null, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Frühstück-Event löschen
app.delete('/api/admin/breakfast-events/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM breakfast_events WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Alle Items für ein Frühstück-Event
app.get('/api/admin/breakfast-events/:breakfastEventId/items', adminAuth, async (req, res) => {
  const { breakfastEventId } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM breakfast_items WHERE breakfast_event_id = $1 ORDER BY sort_order, name',
      [breakfastEventId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item hinzufügen
app.post('/api/admin/breakfast-events/:breakfastEventId/items', adminAuth, async (req, res) => {
  const { breakfastEventId } = req.params;
  const { name, itemType, unit, sortOrder } = req.body;
  if (!name) {
    return res.status(400).json({ error: 'name ist erforderlich' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO breakfast_items (breakfast_event_id, name, item_type, unit, sort_order)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [breakfastEventId, name, itemType || 'bread', unit || 'pieces', sortOrder || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item bearbeiten
app.put('/api/admin/breakfast-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { name, itemType, unit, sortOrder } = req.body;
  try {
    const result = await pool.query(
      `UPDATE breakfast_items SET name = $1, item_type = $2, unit = $3, sort_order = $4
       WHERE id = $5 RETURNING *`,
      [name, itemType, unit, sortOrder || 0, id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Item löschen
app.delete('/api/admin/breakfast-items/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM breakfast_items WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Admin: Report/Einkaufsliste
app.get('/api/admin/breakfast-events/:breakfastEventId/report', adminAuth, async (req, res) => {
  const { breakfastEventId } = req.params;
  try {
    const result = await pool.query(`
      SELECT 
        bi.id, bi.name, bi.item_type, bi.unit,
        COALESCE(SUM(bs.quantity), 0) as total_quantity,
        json_agg(json_build_object('personName', bs.person_name, 'quantity', bs.quantity, 'notes', bs.notes) 
                 ORDER BY bs.person_name) FILTER (WHERE bs.person_name IS NOT NULL) as selections
      FROM breakfast_items bi
      LEFT JOIN breakfast_selections bs ON bi.id = bs.breakfast_item_id
      WHERE bi.breakfast_event_id = $1
      GROUP BY bi.id, bi.name, bi.item_type, bi.unit
      ORDER BY bi.sort_order, bi.name
    `, [breakfastEventId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Alle Frühstück-Events
app.get('/api/breakfast-events', async (req, res) => {
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  try {
    const events = await pool.query(
      'SELECT * FROM breakfast_events WHERE event_id = $1 ORDER BY breakfast_date, breakfast_time',
      [req.eventId]
    );
    
    // Für jedes Frühstück-Event die Items laden
    for (const event of events.rows) {
      const items = await pool.query(
        'SELECT * FROM breakfast_items WHERE breakfast_event_id = $1 ORDER BY sort_order, name',
        [event.id]
      );
      event.items = items.rows;
    }
    
    res.json(events.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Auswahl für eine Person abrufen
app.get('/api/breakfast-selections/:personName', async (req, res) => {
  const { personName } = req.params;
  if (!req.eventId) {
    return res.status(404).json({ error: 'Kein Event gefunden' });
  }
  try {
    const result = await pool.query(`
      SELECT bs.*, be.id as breakfast_event_id
      FROM breakfast_selections bs
      JOIN breakfast_events be ON bs.breakfast_event_id = be.id
      WHERE be.event_id = $1 AND LOWER(bs.person_name) = LOWER($2)
    `, [req.eventId, personName]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// User: Auswahl speichern
app.post('/api/breakfast-selections', async (req, res) => {
  const { personName, breakfastEventId, selections } = req.body; // selections = [{ itemId, quantity, notes }]
  if (!personName?.trim() || !breakfastEventId || !Array.isArray(selections)) {
    return res.status(400).json({ error: 'personName, breakfastEventId und selections sind erforderlich' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Alte Auswahlen für dieses Frühstück-Event löschen
    await client.query(
      'DELETE FROM breakfast_selections WHERE breakfast_event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [breakfastEventId, personName.trim()]
    );
    
    // Neue Auswahlen einfügen (nur wenn quantity > 0)
    for (const selection of selections) {
      if (selection.quantity > 0) {
        await client.query(
          `INSERT INTO breakfast_selections (breakfast_event_id, breakfast_item_id, person_name, quantity, notes)
           VALUES ($1, $2, $3, $4, $5)`,
          [breakfastEventId, selection.itemId, personName.trim(), selection.quantity, selection.notes || null]
        );
      }
    }
    
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  } finally {
    client.release();
  }
});

// User: Auswahl löschen
app.delete('/api/breakfast-selections/:personName/:breakfastEventId', async (req, res) => {
  const { personName, breakfastEventId } = req.params;
  try {
    await pool.query(
      'DELETE FROM breakfast_selections WHERE breakfast_event_id = $1 AND LOWER(person_name) = LOWER($2)',
      [breakfastEventId, personName]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Fehler:', err.message);
    res.status(500).json({ error: 'Datenbankfehler' });
  }
});

// Fallback für SPA – liefert index.html mit dynamischen Meta-Tags (für WhatsApp/Social-Sharing)
// HTML-Escaping für Meta-Tag-Werte (verhindert kaputtes Markup / Injection)
function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Event anhand Subdomain ermitteln (Catch-all läuft außerhalb der /api-Middleware)
async function resolveEventForRequest(req) {
  try {
    const host = req.hostname || req.headers.host || '';
    const subdomain = host.split('.')[0];
    if (subdomain && subdomain !== 'www' && subdomain !== 'localhost') {
      const bySlug = await pool.query('SELECT * FROM events WHERE slug = $1', [subdomain]);
      if (bySlug.rows.length > 0) return bySlug.rows[0];
    }
    const active = await pool.query('SELECT * FROM events WHERE is_active = true LIMIT 1');
    return active.rows[0] || null;
  } catch (err) {
    console.error('resolveEventForRequest Fehler:', err.message);
    return null;
  }
}

// index.html-Pfad (wird bei jedem Request gelesen und mit Event-Daten befüllt)
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

app.get('*', async (req, res) => {
  try {
    const event = await resolveEventForRequest(req);

    // Titel & Beschreibung aus Event-Daten bauen
    let title = 'Brettspielfamilie – Zimmerbuchung';
    let description = 'Zimmerbuchung und Event-Planung der Brettspielfamilie.';
    if (event) {
      title = `${event.name} – Zimmerbuchung`;
      // Datumsbereich für die Beschreibung formatieren
      let dateStr = '';
      try {
        const opts = { day: 'numeric', month: 'long', year: 'numeric' };
        const start = event.start_date ? new Date(event.start_date) : null;
        const end = event.end_date ? new Date(event.end_date) : null;
        if (start && end) {
          dateStr = `${start.toLocaleDateString('de-DE', { day: 'numeric', month: 'long' })} – ${end.toLocaleDateString('de-DE', opts)}`;
        }
      } catch (e) { /* Datum optional */ }
      const parts = [];
      if (dateStr) parts.push(`📅 ${dateStr}`);
      if (event.location_name) parts.push(`📍 ${event.location_name}`);
      description = event.description
        ? event.description
        : (parts.length ? `${event.name} · ${parts.join(' · ')} · Jetzt Bett buchen!` : `${event.name} · Jetzt Bett buchen!`);
    }

    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const fullUrl = `${protocol}://${req.headers.host || ''}${req.originalUrl || '/'}`;

    let html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    html = html
      .split('%%OG_TITLE%%').join(escapeHtmlAttr(title))
      .split('%%OG_DESCRIPTION%%').join(escapeHtmlAttr(description))
      .split('%%OG_URL%%').join(escapeHtmlAttr(fullUrl));

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    console.error('Fehler beim Ausliefern der index.html:', err.message);
    // Notfall-Fallback: Datei unverändert senden
    res.sendFile(INDEX_HTML_PATH);
  }
});

// Server starten (initDB MUSS vor Listen laufen)
async function startServer() {
  try {
    await initDB();
    app.listen(PORT, () => {
      console.log(`🚀 Server läuft auf Port ${PORT}`);
    });
  } catch (err) {
    console.error('❌ Server konnte nicht gestartet werden:', err.message);
    process.exit(1);
  }
}

startServer();
