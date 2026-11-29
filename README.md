# Boekscanner

Een eenvoudige web-app om studieboeken in delen te scannen. Je bedient alles op je computer; de iPhone ligt op een bureaulamp boven het boek en is alleen de camera. De app houdt per boek bij welke pagina's klaar zijn, welke ontbreken en waar je verder moet. De tekst exporteer je als Markdown.

- Werkt zonder account. Boeken en teksten blijven op je computer.
- Tekstherkenning gebeurt op de computer zelf (Nederlands en/of Engels), ook offline.
- Geen installatie nodig: open de link in Safari of Chrome.

## Opstelling

Zet de iPhone via MagSafe op een bureaulamp, **liggend**, met de lens vrij over de rand en recht boven het boek. Zet op de iPhone **Automatisch slot** op **Nooit** (Instellingen › Scherm en helderheid).

## Een boek scannen

1. Open de Boekscanner op je computer en klik op **Nieuw boek**. Vul de titel in, de eerste pagina en eventueel de laatste pagina, en kies de taal.
2. Klik op **Scannen met de lamp**. Er verschijnt een QR-code.
3. Richt de **Camera-app** van je iPhone op de QR-code en tik op de link. Tik daarna één keer op het scherm van de iPhone en leg hem op de lamp. Een volgende keer kun je de pagina gewoon weer openen: hij onthoudt de koppeling.
4. Op de computer zie je het live beeld. Automatisch opnemen en inzoomen staan bij de start uit, zodat je eerst rustig het boek goed kunt leggen. Klik daarna op **Start automatisch opnemen** (of druk op **A**): blader om en houd stil, de iPhone neemt vanzelf op. Of druk zelf op de **spatiebalk**. Met **R** (of **Draaien**) draai je het live beeld een kwartslag; na de eerste herkende opname gebeurt dat vanzelf. Met **Z** (**Inzoomen**) zoomt het beeld in op de pagina's. Met **S** (**Rechtzetten**) trek je een schuin liggend boek recht in het live beeld, alsof het loodrecht onder de camera ligt; zo zie je makkelijker of het boek goed ligt. Inzoomen en Rechtzetten staan bij de start uit. Dat is alleen de weergave: de iPhone blijft op 1x en de opname is altijd het hele beeld.
5. Elke opname komt direct op de computer binnen en wordt op de achtergrond herkend, ook als je intussen iets anders doet. Na elke opname staat er op het live beeld een groen vinkje met de pagina's ("✓ Opgenomen · p. 12–13 · blader door") tot je omslaat; houd je stil zonder om te slaan, dan zie je "Deze pagina is al opgenomen". Onder het beeld telt de app de opnames mee. In de lijst **Opnames** staat de nieuwste bovenaan, met per opname welke pagina's het waarschijnlijk zijn. Klik op een opname om hem na te kijken, ook als hij nog herkend wordt. Met **Nakijken en opslaan** loop je ze één voor één door. Een opname van een open boek wordt twee pagina's.
6. Stoppen mag op elk moment. De volgende keer staat het boek al op de juiste pagina.

De iPhone laat alleen het camerabeeld en een statuslampje zien (groen: klaar, oranje: zoekt computer of beweging). Na een paar seconden wordt het scherm donker; tik erop om het weer te zien.

iPhone en computer moeten op hetzelfde wifi-netwerk zitten. Alleen de kennismaking loopt via de gratis openbare PeerJS-server; de foto's gaan rechtstreeks van telefoon naar computer. Op een netwerk dat apparaten van elkaar afschermt (zoals eduroam) lukt dat niet: zet dan de hotspot van je iPhone aan en verbind de computer daarmee. Valt de verbinding weg, dan blijven opnames op de telefoon bewaard en worden ze verstuurd zodra de verbinding terug is.

Handig om te weten:
- **Volgende pagina** (− / +) zet je op een ander paginanummer, bijvoorbeeld als je pagina's met alleen plaatjes overslaat.
- Bij **Nog niet gescand** zie je welke pagina's ontbreken. Klik erop om daar verder te gaan.
- **Hoofdstukken** zijn optioneel: geef aan op welke pagina een hoofdstuk begint, dan kun je per hoofdstuk exporteren.
- Ligt de foto gedraaid, dan probeert de app zelf de juiste richting. Lukt dat niet, gebruik dan **Draaien**.
- Koppen, citaten en opsommingen worden herkend en als Markdown opgeslagen (`##`, `>`, `-`).
- Cursief en vet worden in de foto gemeten (schuinte en lijndikte per woord) en komen als `*cursief*` en `**vet**` in de tekst. Een hoofdstuknummer met titel wordt één kop; de terugkerende paginakop bovenaan (bijvoorbeeld de boektitel in kapitalen) valt weg.

### Alleen foto's maken

Wil je alleen goede foto's van een boek, zonder herkenning? Klik op het beginscherm op **Alleen foto's maken** (gebruik **Chrome** op de computer).

1. Klik op **Kies map…** en kies een map voor dit boek, bijvoorbeeld Bureaublad › Boekscans › Boeknaam. Het bureaublad zelf mag Chrome niet gebruiken, een map daarin wel.
2. Koppel de iPhone met de QR-code, net als bij scannen. Draai het beeld met **R** tot je het boek kunt lezen; de foto's krijgen die draaiing mee.
3. Klik op **Start automatisch opnemen** (of druk op de spatiebalk per pagina). Elke opname komt als `0001.jpg`, `0002.jpg`, … in de map. Een opname te veel? Druk op **⌫**. Kom je later terug, dan nummert de app verder waar de map gebleven is.

In Safari kan een website niet in een map opslaan; daar gaan de foto's met dezelfde namen naar Downloads.

**PDF maken.** Klaar met scannen? Klik rechts op **Maak PDF**. De app leest alle foto's uit de map op volgorde, zet ze zelf rechtop (ook als je **R** vergeten bent), knipt elke foto bij de rug in twee pagina's, zet ze recht, snijdt bureau en lampkap weg en maakt het papier egaal wit. Foto's en grafieken blijven in kleur. De pdf komt als `Boeknaam.pdf` in dezelfde map. Staat er één pagina per foto, zet dan het vinkje bij **Elke foto in twee pagina's knippen** uit. De app leest ook de paginanummers. Staat een foto op de verkeerde plek (bijvoorbeeld een pagina die je later nog eens hebt gefotografeerd), dan zet hij die op zijn plek, en hij meldt welke pagina's lijken te ontbreken of dubbel zijn. Hij verplaatst alleen op een nummer dat hij zeker leest; foto's zonder nummer blijven waar ze waren. Een bijna lege pagina krijgt hetzelfde kader als de volle pagina's ervoor of erna. De eerste foto geldt als omslag en wordt niet geknipt. De pdf is nog niet doorzoekbaar (geen tekstlaag).

### Boeken die nog op de iPhone staan

Heb je eerder op de iPhone zelf gescand? Open de app op de iPhone, tik op **Back-up maken** en zet die back-up op de computer terug met **Back-up terugzetten** (de ••• rechtsboven op het beginscherm).

## Exporteren en back-up

- **Exporteren** (bij Pagina's): de hele tekst of één hoofdstuk als Markdown-bestand (`.md`). Met **Downloaden (.md)** komt het bestand in Downloads op je computer. **Kopiëren** zet de tekst op het klembord.
- **Back-up** (de ••• rechtsboven op het beginscherm): sla af en toe een back-up op in iCloud Drive. Daarin staan alle teksten en de voortgang, zonder foto's. Met **Back-up terugzetten** haal je alles terug, ook op een andere computer.

## Publiceren op GitHub Pages

1. Maak op github.com een nieuwe, **openbare** repository aan, bijvoorbeeld `boekscanner`.
2. Zet de bestanden uit deze map erin (`git push`, of upload ze via de website).
3. Ga naar **Settings → Pages**. Kies bij *Source* **Deploy from a branch**, branch `main`, map `/ (root)`, en tik op **Save**.
4. Na een minuut staat de app op `https://<jouw-gebruikersnaam>.github.io/boekscanner/`.

## Techniek (voor wie wil aanpassen)

Gewone HTML, CSS en JavaScript, zonder build-stap.

| Bestand | Wat |
|---|---|
| `index.html` | De pagina |
| `app.js` | Opslag (IndexedDB), schermen, scannen, export |
| `scan.js` | Voorbewerking van de foto: pagina vinden, perspectief, scheefstand, kromme regels, kaderlijnen, grote beginletters |
| `ocr.js` | Tekstherkenning en het opbouwen van de Markdown (alinea's, koppen, citaten, opsommingen) |
| `ocr-worker.js`, `ocr-client.js` | Herkenning in een eigen worker met een wachtrij, zodat de app klikbaar blijft |
| `koppel.js` | Koppeling iPhone ↔ computer (WebRTC via PeerJS) en opslag van opnames |
| `lamp.html`, `lamp.js` | De camera op de iPhone: live beeld, automatisch opnemen bij stilstand |
| `foto.html`, `foto.js` | Alleen foto's: opnames op volgorde in een gekozen map, zonder herkenning (test: `node tests/run-foto-test.mjs`) |
| `pdf.js`, `pdf-worker.js` | Maak PDF: foto's uit de map knippen, rechtzetten, wit maken en als één pdf schrijven (test: `node tests/run-pdf-test.mjs`) |
| `paginering.js` | Maak PDF: volgorde controleren en herstellen op de paginanummers (test: `node tests/run-paginering-test.mjs`) |
| `style.css` | Vormgeving (licht en donker) |
| `sw.js` | Offline werken |
| `vendor/` | Tesseract.js (tekstherkenning, Apache-2.0) met Nederlandse en Engelse taaldata |

Lokaal testen: `python3 -m http.server 8080` in deze map, en dan naar `http://localhost:8080` gaan.

Tekstherkenning testen: `node tests/run-ocr-tests.mjs` (Node en Playwright nodig). Dit herkent de testfoto's in `tests/fixtures` (scheef, opbollende pagina, omslag, studieboek met kader en opsommingen, en drie echte iPhone-foto's van een dik boek) en controleert de woorden en de opmaak. De uitvoer komt in `tests/out/`.

Nauwkeurigheid meten: `node tests/run-accuracy.mjs`. Dit vergelijkt de herkenning met handmatig nagekeken tekst van tien pagina's uit lampfoto's (`tests/fixtures/referentie/`) en geeft per pagina het percentage woorden dat precies goed is (hoofdletters tellen mee, leestekens niet). `MAXSIDE=2200` meet op iPhone-resolutie (standaard 4096, zoals op de computer), `SHOW=1` toont de fouten.

De hele flow op de computer testen (koppelen, opnemen, nakijken, exporteren) met een nagemaakte iPhone-camera: `npm i --no-save peer && node tests/run-flow-test.mjs` (ook ffmpeg nodig).
