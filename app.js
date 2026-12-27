// ============================================================
// FIREBASE CONFIGURATION & CONSTANTS
// ============================================================
const FIREBASE_URL = "https://rezepte-hub-default-rtdb.europe-west1.firebasedatabase.app";

// Default-Rezepte (werden in Firebase hochgeladen, falls die DB leer ist)
const DEFAULT_RECIPES = {};

// ============================================================
// STATE
// ============================================================
let recipes = {}; // Geladen von Cache / Firebase / Fallback
let currentRecipe = null;
let allLabels = [];
let activeLabelFilters = new Set();
let labelsEditingMode = false;
let labelSections = [];
let labelSortables = [];
let sectionsSortable = null;
let basePortion = 1;
let currentPortion = 1;
let sortableIngredients = null;
let recentRecipeIds = [];
let html5Qrcode = null;             // Kamera-Scanner Instanz
let productCache = {};              // In-Memory-Cache: Barcode → Produkt-Daten
let ingredientSearchCache = {};     // In-Memory-Cache: Suchbegriff → Ergebnisliste
let scanCooldown = false;           // Verhindert mehrfaches Auslösen des gleichen Frames
let autosaveTimeout = null;
let selectedIngredientIndex = -1;   // Für das Detail-Modal
let previousView = 'main-view';      // Speichert die vorherige Ansicht für Zurück-Buttons


// ============================================================
// ANMELDUNG & ZUGRIFFSSCHUTZ
// Den eigentlichen Schutz übernehmen die Regeln in der Firebase-Konsole.
// Die App blendet nur aus, was ohne Anmeldung ohnehin abgelehnt würde.
// ============================================================
const FIREBASE_CONFIG = {
    // Kein Passwort: Dieser Schlüssel benennt nur das Projekt und darf öffentlich sein.
    apiKey: "AIzaSyCsqOt8_jcq9RHlImtEOHwmEaZCFhQDIK8",
    authDomain: "rezepte-hub.firebaseapp.com",
    databaseURL: FIREBASE_URL,
    projectId: "rezepte-hub",
    appId: "1:1000236670979:web:edffe825c2db1b6b236e36"
};
const PUBLIC_PATHS = ['recipes', 'labels', 'label_sections', 'deleted_recipes'];

let auth = null;
let idToken = null;
let idTokenExpires = 0;
// Letzter bekannter Stand, damit ein angemeldetes Gerät auch offline weiter bearbeiten kann
let isEditor = localStorage.getItem('is_editor') === '1';
let resolveAuthReady;
const authReady = new Promise(resolve => { resolveAuthReady = resolve; });

async function refreshIdToken() {
    const user = auth && auth.currentUser;
    if (!user) {
        idToken = null;
        idTokenExpires = 0;
        return null;
    }
    const result = await user.getIdTokenResult();
    idToken = result.token;
    idTokenExpires = new Date(result.expirationTime).getTime();
    return idToken;
}

// Ersatz für fetch() bei allen Datenbankzugriffen: hängt die Anmeldung an.
async function dbFetch(url, options = {}) {
    const isWrite = (options.method || 'GET') !== 'GET';
    const firstSegment = url.slice(FIREBASE_URL.length + 1).split(/[/.?]/)[0];
    if (!isWrite && PUBLIC_PATHS.includes(firstSegment)) return fetch(url, options);
    if (isWrite && !isEditor) throw new Error('Nur mit Anmeldung möglich');

    // Ohne await, solange das Token gültig ist: So geht das Speichern beim Schließen der Seite noch raus.
    if (!idToken || idTokenExpires - Date.now() < 60000) {
        await authReady;
        await refreshIdToken();
    }
    if (!idToken) throw new Error('Nicht angemeldet');
    return fetch(url + (url.includes('?') ? '&' : '?') + 'auth=' + encodeURIComponent(idToken), options);
}

function requireEditor() {
    if (isEditor) return true;
    showToast('Bitte anmelden', 'Das geht nur mit einem freigegebenen Konto.', true);
    return false;
}

function applyAccessMode() {
    document.body.classList.toggle('read-only', !isEditor);
    ['rv-titel', 'rv-kurzbeschreibung'].forEach(id => {
        document.getElementById(id)?.setAttribute('contenteditable', String(isEditor));
    });
    const label = document.getElementById('auth-label');
    if (label) label.textContent = (auth && auth.currentUser) || isEditor ? 'Abmelden' : 'Anmelden';
}

function setEditor(value) {
    const changed = isEditor !== value;
    isEditor = value;
    if (value) localStorage.setItem('is_editor', '1');
    else localStorage.removeItem('is_editor');
    applyAccessMode();
    if (!changed) return;

    if (!value) {
        if (autosaveTimeout) clearTimeout(autosaveTimeout);
        labelsEditingMode = false;
        document.querySelectorAll('.is-editing').forEach(el => el.classList.remove('is-editing'));
    }
    const recipeView = document.getElementById('recipe-view');
    if (currentRecipe && recipeView && recipeView.style.display !== 'none') loadRecipe(currentRecipe);
}

// Fragt die Datenbank, ob dieses Konto freigegeben ist. Die Liste der Konten steht nur in den Regeln.
async function checkEditorAccess() {
    if (!auth || !auth.currentUser) return false;
    await refreshIdToken();
    const res = await fetch(`${FIREBASE_URL}/.json?orderBy="$key"&limitToFirst=1&auth=${encodeURIComponent(idToken)}`);
    if (res.ok) return true;
    if (res.status === 401 || res.status === 403) return false;
    throw new Error(`Prüfung fehlgeschlagen (${res.status})`);
}

function initAuth() {
    applyAccessMode();
    document.getElementById('btn-auth')?.addEventListener('click', toggleLogin);

    if (typeof firebase === 'undefined') {
        console.error('Anmelde-Baustein konnte nicht geladen werden.');
        resolveAuthReady();
        return;
    }
    firebase.initializeApp(FIREBASE_CONFIG);
    auth = firebase.auth();
    auth.languageCode = 'de';

    auth.onAuthStateChanged(async user => {
        try {
            const allowed = await checkEditorAccess();
            const wasEditor = isEditor;
            setEditor(allowed);
            if (user && !allowed) {
                showToast('Nur Lesen', `${user.email} ist nicht zum Bearbeiten freigegeben.`, true);
            } else if (allowed && !wasEditor) {
                showToast('Angemeldet', 'Du kannst jetzt Rezepte bearbeiten.');
            }
            if (allowed) {
                ingredientSearchCache = {};
                loadRecipesFromFirebase();
                prewarmFirebaseSearchIndex();
            }
        } catch (err) {
            // Offline: letzten bekannten Stand behalten
            console.warn('Anmeldung konnte nicht geprüft werden:', err);
            applyAccessMode();
        } finally {
            resolveAuthReady();
        }
    });
}

async function toggleLogin() {
    if (!auth) {
        showToast('Anmeldung nicht verfügbar', 'Bitte Seite neu laden.', true);
        return;
    }
    if (auth.currentUser) {
        if (!confirm('Auf diesem Gerät abmelden?')) return;
        saveCurrentRecipeImmediately();
        await auth.signOut();
        return;
    }
    try {
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        await auth.signInWithPopup(provider);
    } catch (err) {
        if (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request') return;
        console.error('Anmeldung fehlgeschlagen:', err);
        const hint = err.code === 'auth/popup-blocked'
            ? 'Bitte Pop-ups für diese Seite erlauben.'
            : 'Bitte später noch einmal versuchen.';
        showToast('Anmeldung fehlgeschlagen', hint, true);
    }
}

// Macht Text aus der Datenbank für innerHTML ungefährlich.
// Bereits kodierte Zeichen (z. B. &amp; in Produktnamen) bleiben erhalten.
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&(?!(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ============================================================
// PERFORMANCE UTILITIES
// ============================================================
function debounce(func, wait) {
    let timeout;
    return function (...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

// ============================================================
// TOAST NOTIFICATIONS
// ============================================================
function showToast(title, message, isError = false) {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${isError ? 'toast-error' : ''}`;

    const icon = isError ? '❌' : '✅';
    toast.innerHTML = `
        <div class="toast-icon">${icon}</div>
        <div class="toast-content">
            <div class="toast-title">${escapeHtml(title)}</div>
            <div class="toast-message">${escapeHtml(message)}</div>
        </div>
    `;

    container.appendChild(toast);

    // Automatisch nach 2.5 Sekunden ausfaden
    setTimeout(() => {
        toast.classList.add('fade-out');
        toast.addEventListener('animationend', () => {
            toast.remove();
        });
    }, 2500);
}

// ============================================================
// STALE-WHILE-REVALIDATE CACHING & REST CONNECTIONS
// ============================================================
function loadRecipesFromCache() {
    const cached = localStorage.getItem('recipes_cache');
    if (cached) {
        try {
            recipes = JSON.parse(cached);

            // AUTOMATISCHES LABELS UPGRADE / SEED SYNC:
            // Sicherstellen, dass Standardrezepte immer die schönen Labels haben, selbst bei altem Cache/DB
            Object.keys(DEFAULT_RECIPES).forEach(id => {
                if (recipes[id] && (!recipes[id].labels || recipes[id].labels.length === 0)) {
                    recipes[id].labels = DEFAULT_RECIPES[id].labels;
                }
            });

            console.log("Rezepte blitzschnell aus Cache geladen (SWR):", recipes);
            renderRecipesList();
            updateRecentList();
            setupSearch();
        } catch (e) {
            console.error("Cache Parsing-Fehler:", e);
        }
    } else {
        // Fallback falls gar nichts gecacht ist (Sofortige Bereitschaft)
        recipes = DEFAULT_RECIPES;
        renderRecipesList();
        updateRecentList();
        setupSearch();
    }
}

function loadLabelsFromCache() {
    const cached = localStorage.getItem('global_labels');
    if (cached) {
        try {
            allLabels = JSON.parse(cached);
        } catch (e) { console.error(e); }
    }
    const cachedSections = localStorage.getItem('label_sections');
    if (cachedSections) {
        try {
            labelSections = JSON.parse(cachedSections);
        } catch (e) { console.error(e); }
    }
}

// Änderungen, die ohne Anmeldung nicht hochgeladen werden konnten, bis zur Anmeldung aufheben
function readPendingRecipes() {
    try {
        return JSON.parse(localStorage.getItem('pending_recipes')) || {};
    } catch (e) {
        return {};
    }
}

function restorePendingRecipes() {
    const pending = readPendingRecipes();
    Object.keys(pending).forEach(id => {
        if (!recipes[id] || (pending[id].lastUpdated || 0) > (recipes[id].lastUpdated || 0)) {
            recipes[id] = pending[id];
        }
    });
    localStorage.setItem('recipes_cache', JSON.stringify(recipes));
    localStorage.removeItem('pending_recipes');
}

async function loadRecipesFromFirebase() {
    // 1. Lade SOFORT aus dem lokalen Cache
    loadRecipesFromCache();
    if (isEditor && localStorage.getItem('pending_recipes')) restorePendingRecipes();
    loadLabelsFromCache();

    // Bereinige vorgerfertigte Standardrezepte falls vorhanden
    const defaultIds = ["carbonara-001", "linsendal-002", "avocadotoast-003", "pilzrisotto-004"];
    let cleanedAny = false;
    defaultIds.forEach(id => {
        if (recipes[id]) {
            delete recipes[id];
            cleanedAny = true;
            // Aus Firebase löschen
            dbFetch(`${FIREBASE_URL}/recipes/${id}.json`, { method: 'DELETE' })
                .catch(err => console.warn("Fehler beim Löschen des Standardrezepts:", err));
        }
    });
    if (cleanedAny) {
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));
        renderRecipesList();
        updateRecentList();
        setupSearch();
    }

    // Lade globale Labels und Abschnitte
    try {
        const [labelsRes, sectionsRes] = await Promise.all([
            dbFetch(`${FIREBASE_URL}/labels.json`),
            dbFetch(`${FIREBASE_URL}/label_sections.json`)
        ]);
        if (labelsRes.ok) {
            const ldata = await labelsRes.json();
            if (ldata) {
                allLabels = Object.values(ldata).filter(Boolean);
                localStorage.setItem('global_labels', JSON.stringify(allLabels));
            }
        }
        if (sectionsRes.ok) {
            const sdata = await sectionsRes.json();
            if (sdata && Array.isArray(sdata)) {
                labelSections = sdata;
                localStorage.setItem('label_sections', JSON.stringify(labelSections));
            }
        }
    } catch (e) { console.warn("Konnte Labels/Abschnitte nicht laden", e); }

    // 2. Aktualisiere im Hintergrund von Firebase
    try {
        const [recipesRes, deletedRes] = await Promise.all([
            dbFetch(`${FIREBASE_URL}/recipes.json`),
            dbFetch(`${FIREBASE_URL}/deleted_recipes.json`)
        ]);
        if (!recipesRes.ok) throw new Error("Netzwerkfehler beim Laden der Rezepte");

        let data = await recipesRes.json();
        let deletedData = {};
        try {
            if (deletedRes.ok) {
                deletedData = await deletedRes.json() || {};
            }
        } catch (e) { console.warn("Konnte gelöschte Rezepte nicht parsen", e); }

        // Seeding falls Firebase komplett leer ist und keine gelöschten Rezepte da sind
        if (!data && Object.keys(deletedData).length === 0) {
            if (!isEditor) return;
            console.log("Firebase ist leer. Initialisiere Standardrezepte (Seeding)...");
            await seedDefaultRecipes();
            return;
        }

        // Bereinige Standardrezepte aus Firebase-Antwort (falls noch vorhanden)
        if (data) {
            defaultIds.forEach(id => {
                if (data[id]) {
                    delete data[id];
                    dbFetch(`${FIREBASE_URL}/recipes/${id}.json`, { method: 'DELETE' }).catch(e => {});
                }
            });
        } else {
            data = {};
        }

        // RECONCILIATION: Wenn der lokale Cache Änderungen hat, die nicht auf Firebase sind,
        // behalten wir die lokale Version und synchronisieren sie zurück zu Firebase.
        let mergedRecipes = { ...data };
        let hasLocalEditsToSync = false;

        if (!isEditor) {
            // Nur-Lesen: immer den Stand der Datenbank zeigen, eigene Änderungen aber aufheben
            const pending = readPendingRecipes();
            Object.keys(recipes || {}).forEach(id => {
                const isNewer = !data[id] || (recipes[id].lastUpdated || 0) > (data[id].lastUpdated || 0);
                if (!deletedData[id] && isNewer) pending[id] = recipes[id];
            });
            if (Object.keys(pending).length > 0) localStorage.setItem('pending_recipes', JSON.stringify(pending));
        } else if (recipes) {
            Object.keys(recipes).forEach(id => {
                const localRec = recipes[id];
                const fbRec = data[id];

                // Falls das Rezept auf einem anderen Gerät gelöscht wurde
                if (deletedData[id]) {
                    return; // Überspringen und nicht mergen (wird somit gelöscht)
                }

                if (!fbRec) {
                    // Rezept existiert lokal, aber nicht auf Firebase.
                    // Wenn es nicht in deletedData steht, wurde es neu offline erstellt.
                    mergedRecipes[id] = localRec;
                    hasLocalEditsToSync = true;
                    saveRecipeToFirebase(localRec, false); // Timestamp erhalten
                } else {
                    // Rezept existiert an beiden Stellen. Vergleiche Zeitstempel.
                    const localTime = localRec.lastUpdated || 0;
                    const fbTime = fbRec.lastUpdated || 0;

                    if (fbTime > localTime) {
                        // Firebase hat eine neuere Änderung (von anderem Gerät)
                        mergedRecipes[id] = fbRec;
                    } else if (localTime > fbTime) {
                        // Lokaler Cache hat eine neuere Änderung (wurde offline bearbeitet)
                        mergedRecipes[id] = localRec;
                        hasLocalEditsToSync = true;
                        saveRecipeToFirebase(localRec, false); // Timestamp erhalten
                    } else {
                        // Zeitstempel sind identisch. Falls der Inhalt abweicht, weichen wir auf Firebase aus,
                        // außer das Rezept wird gerade aktiv im UI editiert.
                        const localStr = JSON.stringify(localRec);
                        const fbStr = JSON.stringify(fbRec);
                        if (localStr !== fbStr) {
                            if (currentRecipe && currentRecipe.id === id) {
                                mergedRecipes[id] = localRec;
                                hasLocalEditsToSync = true;
                                saveRecipeToFirebase(localRec, false);
                            } else {
                                mergedRecipes[id] = fbRec;
                            }
                        }
                    }
                }
            });
        }

        // Sicherstellen, dass auch bereits gelöschte Rezepte aus dem Merge gelöscht werden
        Object.keys(deletedData).forEach(id => {
            if (mergedRecipes[id]) {
                delete mergedRecipes[id];
            }
        });

        // Vergleiche eingehende Daten mit dem Cache, um Flackern zu verhindern
        const cachedStr = localStorage.getItem('recipes_cache');
        const incomingStr = JSON.stringify(mergedRecipes);

        if (cachedStr !== incomingStr || hasLocalEditsToSync) {
            console.log("Datenbestand aktualisiert. UI wird flüssig geupdatet...");

            if (isEditor && currentRecipe && currentRecipe.id && mergedRecipes[currentRecipe.id]) {
                mergedRecipes[currentRecipe.id] = currentRecipe;
            }

            recipes = mergedRecipes;

            // Sicherstellen, dass Standardrezepte immer die schönen Labels haben
            Object.keys(DEFAULT_RECIPES).forEach(id => {
                if (recipes[id] && (!recipes[id].labels || recipes[id].labels.length === 0)) {
                    recipes[id].labels = DEFAULT_RECIPES[id].labels;
                }
            });

            localStorage.setItem('recipes_cache', JSON.stringify(recipes));
            renderRecipesList();
            updateRecentList();
            setupSearch();
        } else {
            console.log("Datenbank ist up-to-date.");
        }
    } catch (error) {
        console.error("Fehler beim Hintergrund-Sync mit Firebase:", error);
        // Da der Cache geladen ist, läuft die App einfach flüssig weiter!
    }
}

async function seedDefaultRecipes() {
    try {
        const response = await dbFetch(`${FIREBASE_URL}/recipes.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(DEFAULT_RECIPES)
        });
        if (!response.ok) throw new Error("Fehler beim Seeding");

        recipes = JSON.parse(JSON.stringify(DEFAULT_RECIPES));
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));
        showToast("Datenbank bereit", "Standardrezepte wurden in Firebase geladen.");
        renderRecipesList();
        updateRecentList();
        setupSearch();
    } catch (error) {
        console.error("Fehler beim Seeding:", error);
        recipes = DEFAULT_RECIPES;
        renderRecipesList();
    }
}

async function saveRecipeToFirebase(recipe, updateTimestamp = true) {
    if (!isEditor) return;
    try {
        if (updateTimestamp) {
            recipe.lastUpdated = Date.now();
        }
        // Aktualisiere lokalen Arbeitsspeicher
        recipes[recipe.id] = recipe;
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));

        // Schreibe asynchron in den Hintergrund
        const response = await dbFetch(`${FIREBASE_URL}/recipes/${recipe.id}.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(recipe)
        });
        if (!response.ok) throw new Error("Fehler beim Senden");
        console.log(`Rezept ${recipe.id} in Firebase gespeichert!`);
    } catch (error) {
        console.error("Fehler beim Speichern in Firebase:", error);
        showToast("Hintergrund-Sync", "Konnte nicht in Cloud sichern. Lokal gespeichert.", true);
    }
}

function formatDuration(minutes) {
    if (minutes === undefined || minutes === null || isNaN(minutes) || minutes <= 0) return '—';
    const min = parseInt(minutes);
    if (min < 60) {
        return `${min}min`;
    } else {
        const h = Math.floor(min / 60);
        const m = min % 60;
        if (m === 0) {
            return `${h}h`;
        }
        return `${h}h ${m}min`;
    }
}

// ============================================================
// NUTRI-SCORE CALCULATION & HELPER
// ============================================================
const NUTRI_COLORS = { A: 'nutri-seg-a', B: 'nutri-seg-b', C: 'nutri-seg-c', D: 'nutri-seg-d', E: 'nutri-seg-e' };
const NUTRI_ORDER = ['A', 'B', 'C', 'D', 'E'];

function scoreToLetter(score) {
    if (score === null || score === undefined || score === '' || isNaN(score)) return null;
    const num = parseFloat(score);
    if (num <= -1) return 'A';
    if (num <= 2) return 'B';
    if (num <= 10) return 'C';
    if (num <= 18) return 'D';
    return 'E';
}

function letterToNutriScoreValue(letter) {
    if (!letter) return null;
    const l = letter.trim().toUpperCase();
    if (l === 'A') return 1;
    if (l === 'B') return 2;
    if (l === 'C') return 3;
    if (l === 'D') return 4;
    if (l === 'E') return 5;
    return null;
}

function nutriScoreValueToLetter(value) {
    const v = Math.round(value);
    if (v === 1) return 'A';
    if (v === 2) return 'B';
    if (v === 3) return 'C';
    if (v === 4) return 'D';
    if (v === 5) return 'E';
    return null;
}

function applyNutriScore(score) {
    const scaleEl = document.getElementById('rv-nutriscore');
    if (!scaleEl) return;
    const upper = score ? score.trim().toUpperCase() : '';
    const isValid = ['A', 'B', 'C', 'D', 'E'].includes(upper);
    scaleEl.dataset.score = isValid ? upper : '';
    scaleEl.querySelectorAll('.nutri-seg').forEach(seg => {
        seg.classList.toggle('active', isValid && seg.dataset.letter === upper);
    });
}

// ============================================================
// NUTRITION PER PORTION CALCULATOR (NEW)
// ============================================================
function getNutritionPerPortion(recipe) {
    const portionen = Math.max(1, recipe.portionen || 1);
    const zutaten = recipe.zutaten || [];
    const nw = recipe.naehrwerte || {};

    const keys = [
        'energy-kcal', 'fat', 'saturated-fat', 'carbohydrates', 
        'sugars', 'fiber', 'proteins', 'salt'
    ];

    const sums = {};
    const hasData = {};
    keys.forEach(k => {
        sums[k] = 0;
        hasData[k] = false;
    });

    let totalWeight = 0;
    let hasAnyIngredientData = false;

    zutaten.forEach(z => {
        const grams = convertIngredientToGrams(z.menge, z.einheit, z.stkInGrams);
        if (grams > 0) {
            totalWeight += grams;
            if (z.naehrwerte) {
                keys.forEach(k => {
                    const key100g = k === 'energy-kcal' ? 'energy-kcal_100g' : (k + '_100g');
                    const val100g = z.naehrwerte[key100g];
                    if (val100g !== undefined && val100g !== null && !isNaN(val100g)) {
                        sums[k] += (val100g * grams) / 100;
                        hasData[k] = true;
                        hasAnyIngredientData = true;
                    }
                });
            }
        }
    });

    const result = {};
    const round1 = v => Math.round(v * 10) / 10;

    keys.forEach(k => {
        const key100g = k === 'energy-kcal' ? 'energy-kcal_100g' : (k + '_100g');
        
        if (hasAnyIngredientData) {
            // Calculate directly from ingredients (assess each parameter individually)
            if (hasData[k]) {
                const perPortion = sums[k] / portionen;
                result[k] = k === 'energy-kcal' ? Math.round(perPortion) : round1(perPortion);
            } else {
                result[k] = null;
            }
        } else {
            // Fallback: Calculate from recipe-level naehrwerte using total recipe weight (converting all units!)
            if (nw[key100g] !== undefined && nw[key100g] !== null && !isNaN(nw[key100g])) {
                if (totalWeight === 0) {
                    // Fallback if no weight can be calculated
                    result[k] = nw[key100g];
                } else {
                    const gramsPerPortion = totalWeight / portionen;
                    const perPortion = (nw[key100g] * gramsPerPortion) / 100;
                    result[k] = k === 'energy-kcal' ? Math.round(perPortion) : round1(perPortion);
                }
            } else {
                result[k] = null;
            }
        }
    });

    return result;
}

function updateNutritionDisplay(recipe) {
    const per = getNutritionPerPortion(recipe);
    const fmt = v => (v !== null && v !== undefined) ? v : '—';

    const energyVal = fmt(per['energy-kcal']);
    document.getElementById('nw-energy-kcal').textContent = energyVal;

    const kcalEl = document.getElementById('rv-kalorien');
    if (kcalEl) {
        kcalEl.textContent = energyVal;
    }

    if (per['energy-kcal'] !== null && per['energy-kcal'] !== undefined) {
        recipe.kalorien = per['energy-kcal'];
    }

    document.getElementById('nw-fat').textContent = fmt(per['fat']);
    document.getElementById('nw-saturated-fat').textContent = fmt(per['saturated-fat']);
    document.getElementById('nw-carbohydrates').textContent = fmt(per['carbohydrates']);
    document.getElementById('nw-sugars').textContent = fmt(per['sugars']);
    document.getElementById('nw-fiber').textContent = fmt(per['fiber']);
    document.getElementById('nw-proteins').textContent = fmt(per['proteins']);
    document.getElementById('nw-salt').textContent = fmt(per['salt']);
}

// ============================================================
// WEIGHTED NUTRITIONAL ENGINE
// ============================================================
function convertIngredientToGrams(menge, einheit, stkInGrams) {
    if (typeof menge !== 'number' || isNaN(menge)) {
        menge = parseFloat(menge) || 0;
    }
    const u = (einheit || '').trim().toLowerCase();
    switch (u) {
        case 'g':
            return menge;
        case 'ml':
            return menge; // 1 ml ≈ 1 g
        case 'cl':
            return menge * 10; // 1 cl = 10 ml ≈ 10 g
        case 'stk.':
        case 'stk':
            const factor = parseFloat(stkInGrams) || 100;
            return menge * factor;
        case 'tl':
            return menge * 3; // 1 TL = 3 g
        case 'el':
            return menge * 10; // 1 EL = 10 g
        default:
            return menge; // Fallback
    }
}

function recalculateRecipeNutrition(recipe) {
    if (!recipe.zutaten || recipe.zutaten.length === 0) {
        recipe.naehrwerte = null;
        recipe.kalorien = 0;
        recipe.nutriScore = null;
        return;
    }

    let hasBarcodedIngredients = false;

    // Initialisiere Nährwert-Schnittsummen (absolute Mengen)
    const totalNutrients = {
        'energy-kcal_100g': 0,
        'fat_100g': 0,
        'saturated-fat_100g': 0,
        'carbohydrates_100g': 0,
        'sugars_100g': 0,
        'fiber_100g': 0,
        'proteins_100g': 0,
        'salt_100g': 0
    };

    // Tracken des Gewichts pro Nährwert zur Vermeidung von Verwässerung
    const weightForNutrient = {};
    for (const key in totalNutrients) {
        weightForNutrient[key] = 0;
    }

    let weightedScoreSum = 0;
    let scoreWeightTotal = 0;

    recipe.zutaten.forEach(z => {
        const grams = convertIngredientToGrams(z.menge, z.einheit, z.stkInGrams);

        if (z.naehrwerte && grams > 0) {
            for (const key in totalNutrients) {
                if (z.naehrwerte[key] !== undefined && z.naehrwerte[key] !== null && !isNaN(z.naehrwerte[key])) {
                    hasBarcodedIngredients = true;
                    totalNutrients[key] += z.naehrwerte[key] * (grams / 100);
                    weightForNutrient[key] += grams;
                }
            }
        }

        // Nutri-Score: Zutat muss mindestens 30g wiegen
        if (grams >= 30 && z.nutriscore_score !== undefined && z.nutriscore_score !== null) {
            const letter = scoreToLetter(z.nutriscore_score);
            const val = letterToNutriScoreValue(letter);
            if (val !== null) {
                weightedScoreSum += val * grams;
                scoreWeightTotal += grams;
            }
        }
    });

    if (hasBarcodedIngredients) {
        // Berechne Nährwert pro 100g des fertigen Rezepts
        recipe.naehrwerte = {};
        for (const key in totalNutrients) {
            const w = weightForNutrient[key];
            if (w > 0) {
                recipe.naehrwerte[key] = Math.round((totalNutrients[key] / (w / 100)) * 10) / 10;
            } else {
                recipe.naehrwerte[key] = 0;
            }
        }

        // Verwende getNutritionPerPortion zur konsistenten Kcal-Berechnung!
        const perPortion = getNutritionPerPortion(recipe);
        if (perPortion['energy-kcal'] !== null && perPortion['energy-kcal'] !== undefined) {
            recipe.kalorien = perPortion['energy-kcal'];
            const kcalEl = document.getElementById('rv-kalorien');
            if (kcalEl) {
                kcalEl.textContent = recipe.kalorien;
            }
        }
    }

    // Berechne gewichteten Nutri-Score (auch unabhängig von Barcoded-Ingredients, da nun rein manuell/buchstabenbasiert)
    if (scoreWeightTotal > 0) {
        const avgScore = weightedScoreSum / scoreWeightTotal;
        recipe.nutriScore = nutriScoreValueToLetter(avgScore);
    } else {
        recipe.nutriScore = null;
    }
}

function recalculateRecipeCost(recipe) {
    if (!recipe.zutaten || recipe.zutaten.length === 0) {
        recipe.kosten = 0;
        const costEl = document.getElementById('rv-kosten');
        if (costEl) {
            costEl.textContent = '0.00';
        }
        return;
    }
    let totalCost = 0;
    let hasPricedIngredients = false;

    recipe.zutaten.forEach(z => {
        if (z.preisProKg !== undefined && z.preisProKg !== null && z.preisProKg > 0) {
            hasPricedIngredients = true;
            const grams = convertIngredientToGrams(z.menge, z.einheit, z.stkInGrams);
            totalCost += grams * (z.preisProKg / 1000);
        }
    });

    if (hasPricedIngredients) {
        recipe.kosten = Math.round(totalCost * 100) / 100;
        const costEl = document.getElementById('rv-kosten');
        if (costEl) {
            const portionen = Math.max(1, recipe.portionen || 1);
            costEl.textContent = (recipe.kosten / portionen).toFixed(2);
        }
    }
}

// ============================================================
// MARKDOWN RENDERER WITH INTERACTIVE TASK ITEMS
// ============================================================
// ============================================================
// PREPARATION STEPS & SECTIONS ENGINE
// ============================================================
function parseMarkdownToSteps(mdText) {
    const lines = mdText.split('\n');
    const structure = [];
    lines.forEach(line => {
        const clean = line.trim();
        if (clean.startsWith('##')) {
            structure.push({ type: 'section', text: clean.replace('##', '').trim() });
        } else if (clean.startsWith('- [x]')) {
            structure.push({ type: 'step', text: clean.replace('- [x]', '').trim(), completed: true });
        } else if (clean.startsWith('- [ ]')) {
            structure.push({ type: 'step', text: clean.replace('- [ ]', '').trim(), completed: false });
        } else if (clean.length > 0) {
            structure.push({ type: 'step', text: clean, completed: false });
        }
    });
    return structure;
}

let sortablePrep = null;

function renderPreparationEditor(recipe) {
    const list = document.getElementById('prep-steps-list');
    list.innerHTML = '';
    const structure = parseMarkdownToSteps(recipe.beschreibung || '');

    let stepCount = 1;
    structure.forEach((item, index) => {
        const div = document.createElement('div');
        if (item.type === 'section') {
            div.className = 'prep-section-item';
            div.dataset.type = 'section';
            div.innerHTML = `
                <span class="prep-drag-handle"><i data-feather="menu"></i></span>
                <h3 class="section-title" contenteditable="${isEditor}" data-placeholder="Abschnitts-Titel...">${escapeHtml(item.text)}</h3>
                <button class="zutat-delete-btn" title="Abschnitt entfernen"><i data-feather="x"></i></button>
            `;
        } else {
            div.className = 'prep-step-item' + (item.completed ? ' is-completed' : '');
            div.dataset.type = 'step';
            div.innerHTML = `
                <span class="prep-drag-handle"><i data-feather="menu"></i></span>
                <span class="step-number" title="Status umschalten">${stepCount++}</span>
                <p class="step-content" contenteditable="${isEditor}" data-placeholder="Schritt beschreiben...">${escapeHtml(item.text)}</p>
                <button class="zutat-delete-btn" title="Schritt entfernen"><i data-feather="x"></i></button>
            `;
        }
        div.querySelector('.zutat-delete-btn').addEventListener('click', () => {
            div.remove();
            syncPreparationToMarkdown();
            saveCurrentRecipeImmediately();
        });
        const stepNumber = div.querySelector('.step-number');
        if (stepNumber) stepNumber.addEventListener('click', () => toggleStepCompleted(stepNumber));
        list.appendChild(div);
    });
    if (typeof feather !== 'undefined') feather.replace();

    const box = document.querySelector('.zubereitung-box');
    const isEditing = box && box.classList.contains('is-editing');

    // Sortable für die gesamte Liste (erlaubt Verschieben über Sektionen hinweg)
    if (sortablePrep) sortablePrep.destroy();
    if (typeof Sortable !== 'undefined') {
        sortablePrep = new Sortable(list, {
            handle: '.prep-drag-handle',
            animation: 150,
            ghostClass: 'sortable-ghost',
            disabled: !isEditing, // Nur wenn im Edit-Modus aktiv
            onEnd: () => {
                syncPreparationToMarkdown();
                saveCurrentRecipeImmediately();
                renderPreparationEditor(currentRecipe); // Re-render um Nummern zu korrigieren
            }
        });
    }

    // Event-Listener für Änderungen
    list.querySelectorAll('[contenteditable="true"]').forEach(el => {
        el.addEventListener('input', () => triggerAutosave());
    });
}

function toggleStepCompleted(el) {
    const parent = el.parentElement;
    parent.classList.toggle('is-completed');
    syncPreparationToMarkdown();
    saveCurrentRecipeImmediately();
}

function syncPreparationToMarkdown() {
    const list = document.getElementById('prep-steps-list');
    if (!list) return;
    let md = '';
    
    // Verwende .children statt .childNodes, um Textknoten/Leerzeichen zu ignorieren
    Array.from(list.children).forEach(node => {
        if (!node || typeof node.querySelector !== 'function') return;
        
        const title = node.querySelector('.section-title');
        const content = node.querySelector('.step-content');
        const isCompleted = node.classList.contains('is-completed');

        if (title) {
            md += `\n## ${title.textContent.trim()}\n`;
        } else if (content) {
            const prefix = isCompleted ? '- [x]' : '- [ ]';
            md += `${prefix} ${content.textContent.trim()}\n`;
        }
    });
    
    if (currentRecipe) {
        currentRecipe.beschreibung = md.trim();
    }
}


function addPrepStep() {
    syncPreparationToMarkdown();
    currentRecipe.beschreibung += '\n- [ ] ';
    renderPreparationEditor(currentRecipe);
    saveCurrentRecipeImmediately();

    // Focus auf das letzte Element
    setTimeout(() => {
        const items = document.querySelectorAll('.prep-step-item .step-content');
        if (items.length) items[items.length - 1].focus();
    }, 50);
}

function addPrepSection() {
    syncPreparationToMarkdown();
    currentRecipe.beschreibung += '\n## ';
    renderPreparationEditor(currentRecipe);
    saveCurrentRecipeImmediately();

    // Focus auf das letzte Element
    setTimeout(() => {
        const items = document.querySelectorAll('.prep-section-item .section-title');
        if (items.length) items[items.length - 1].focus();
    }, 50);
}

function deletePrepItem(index) {
    // Diese Funktion wird durch die Inline-Delete-Logik in renderPreparationEditor ersetzt
    syncPreparationToMarkdown();
    renderPreparationEditor(currentRecipe);
    saveCurrentRecipeImmediately();
}



// ============================================================
// INGREDIENT RENDERER
// ============================================================
function renderIngredients(zutaten, curPort, basePort) {
    const list = document.getElementById('zutaten-list');
    list.innerHTML = '';

    zutaten.forEach((z, index) => {
        const scaledMenge = Math.round((z.menge * curPort / basePort) * 10) / 10;
        const li = document.createElement('li');
        li.className = 'zutat-item';

        li.dataset.index = index;
        if (z.barcode) li.dataset.barcode = z.barcode;
        if (z.naehrwerte) li.dataset.naehrwerte = JSON.stringify(z.naehrwerte);
        if (z.stkInGrams) li.dataset.stkInGrams = z.stkInGrams;
        if (z.preisProKg) li.dataset.preisProKg = z.preisProKg;
        if (z.product_quantity) li.dataset.productQuantity = z.product_quantity;
        if (z.brands) li.dataset.brands = z.brands;
        if (z.nutriscore_score !== undefined && z.nutriscore_score !== null) {
            li.dataset.nutriscoreScore = z.nutriscore_score;
        }

        // Dynamischer Dropdown-Generator für Einheiten (streng ohne Fallback)
        const fixedUnits = ["g", "ml", "cl", "Stk.", "TL", "EL"];
        let selectOptionsHtml = '';
        fixedUnits.forEach(u => {
            selectOptionsHtml += `<option value="${u}" ${z.einheit === u ? 'selected' : ''}>${u}</option>`;
        });

        const baseGrams = convertIngredientToGrams(z.menge, z.einheit, z.stkInGrams);
        const hasKcal = z.naehrwerte && z.naehrwerte['energy-kcal_100g'] !== undefined && z.naehrwerte['energy-kcal_100g'] !== null && z.naehrwerte['energy-kcal_100g'] > 0;
        const hasQty = z.product_quantity !== undefined && z.product_quantity !== null && z.product_quantity > 0;
        const hasPrice = z.preisProKg !== undefined && z.preisProKg !== null && z.preisProKg > 0;
        const letter = scoreToLetter(z.nutriscore_score);
        const hasNutri = (baseGrams < 30) || (letter !== null && ['A', 'B', 'C', 'D', 'E'].includes(letter));
        const isMissingInfo = !hasKcal || !hasQty || !hasPrice || !hasNutri;

        const asteriskHtml = isMissingInfo 
            ? `<span class="ingredient-missing-asterisk" style="color: #cbd5e1; margin-left: 4px; font-weight: bold; cursor: help;" title="Unvollständige Daten (Kcal, Menge, Preis oder Nutri-Score fehlt)">*</span>`
            : '';

        li.innerHTML = `
            <span class="zutat-drag-handle"><i data-feather="menu"></i></span>
            <span class="zutat-menge" contenteditable="${isEditor}" data-base="${escapeHtml(z.menge)}">${scaledMenge}</span>
            <select class="zutat-einheit-select" ${isEditor ? '' : 'disabled'}>
                ${selectOptionsHtml}
            </select>
            <span class="zutat-name-wrapper">
                <span class="zutat-name" contenteditable="${isEditor}">${escapeHtml(z.name)}</span>${asteriskHtml}
            </span>
            <button class="zutat-delete-btn" title="Zutat entfernen"><i data-feather="x"></i></button>
        `;
        li.querySelector('.zutat-delete-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteIngredient(index);
        });
        li.querySelectorAll('.zutat-menge, .zutat-name, .zutat-einheit-select').forEach(el => {
            el.addEventListener('click', (e) => e.stopPropagation());
        });
        list.appendChild(li);

        // Klick auf Verschiebe-Button öffnet Details im Bearbeitungsmodus
        const dragHandle = li.querySelector('.zutat-drag-handle');
        if (dragHandle) {
            dragHandle.onclick = (e) => {
                e.stopPropagation();
                const box = document.querySelector('.zutaten-box');
                if (box && box.classList.contains('is-editing')) {
                    openIngredientModal(index);
                }
            };
        }

        // Autosave anhängen für name und menge
        li.querySelectorAll('.zutat-menge, .zutat-name').forEach(el => {
            el.addEventListener('input', () => triggerAutosave());
        });

        // Event-Listener für Einheitsänderung mit Popup bei Stk.
        const selectEl = li.querySelector('.zutat-einheit-select');
        if (selectEl) {
            selectEl.addEventListener('change', (e) => {
                const newUnit = e.target.value;
                if (newUnit === 'Stk.') {
                    const currentVal = z.stkInGrams || 100;
                    const weightStr = prompt(`Wie viel Gramm wiegt 1 Stück (Stk.) dieser Zutat ("${z.name || 'Unbenannt'}")?`, currentVal);
                    const weight = parseFloat(weightStr);
                    if (!isNaN(weight) && weight > 0) {
                        z.stkInGrams = weight;
                        li.dataset.stkInGrams = weight;
                    } else {
                        z.stkInGrams = currentVal;
                        li.dataset.stkInGrams = currentVal;
                    }
                }
                syncIngredientsFromDOM();
                saveCurrentRecipeImmediately();
            });
        }
    });

    if (typeof feather !== 'undefined') feather.replace();

    if (sortableIngredients) sortableIngredients.destroy();
    if (typeof Sortable !== 'undefined') {
        const box = document.querySelector('.zutaten-box');
        const isEditing = box && box.classList.contains('is-editing');
        sortableIngredients = new Sortable(list, {
            handle: '.zutat-drag-handle',
            animation: 150,
            ghostClass: 'sortable-ghost',
            disabled: !isEditing,
            onEnd: () => {
                syncIngredientsFromDOM();
                saveCurrentRecipeImmediately();
            }
        });
    }
}

function syncIngredientsFromDOM() {
    const items = document.querySelectorAll('.zutat-item');
    currentRecipe.zutaten = Array.from(items).map(li => {
        const selectEl = li.querySelector('.zutat-einheit-select');
        const unit = selectEl ? selectEl.value : 'g';

        const domMenge = parseFloat(li.querySelector('.zutat-menge').textContent) || 0;
        const baseMenge = (currentPortion > 0 && basePortion > 0)
            ? (domMenge * basePortion / currentPortion)
            : domMenge;

        const nutriscoreVal = li.dataset.nutriscoreScore;
        const nutriscoreScore = (nutriscoreVal !== undefined && nutriscoreVal !== null && nutriscoreVal !== 'null' && nutriscoreVal !== '')
            ? parseFloat(nutriscoreVal)
            : null;

        return {
            menge: Math.round(baseMenge * 100) / 100,
            einheit: unit,
            name: li.querySelector('.zutat-name').textContent.trim(),
            barcode: li.dataset.barcode || null,
            naehrwerte: li.dataset.naehrwerte ? JSON.parse(li.dataset.naehrwerte) : null,
            stkInGrams: li.dataset.stkInGrams ? parseFloat(li.dataset.stkInGrams) : null,
            preisProKg: li.dataset.preisProKg ? parseFloat(li.dataset.preisProKg) : null,
            product_quantity: li.dataset.productQuantity ? parseFloat(li.dataset.productQuantity) : null,
            brands: li.dataset.brands || null,
            nutriscore_score: nutriscoreScore
        };
    });
}


// ============================================================
// LOAD RECIPE INTO DETAIL VIEW
// ============================================================
function loadRecipe(recipe) {
    currentRecipe = JSON.parse(JSON.stringify(recipe));
    
    // Robuste Ausfallmechanismen für Portionen
    basePortion = recipe.portionen || 2;
    currentPortion = recipe.portionen || 2;
    currentRecipe.portionen = currentPortion;

    // Robuste Ausfallmechanismen für alle Felder
    currentRecipe.titel = recipe.titel || '';
    currentRecipe.kurzbeschreibung = recipe.kurzbeschreibung || '';
    currentRecipe.kalorien = recipe.kalorien || 0;
    currentRecipe.kosten = recipe.kosten || 0;
    currentRecipe.dauer = recipe.dauer || 0;
    currentRecipe.nutriScore = recipe.nutriScore || null;
    currentRecipe.zutaten = recipe.zutaten || [];
    currentRecipe.naehrwerte = recipe.naehrwerte || null;
    currentRecipe.beschreibung = recipe.beschreibung !== undefined && recipe.beschreibung !== null ? recipe.beschreibung : '';
    currentRecipe.labels = recipe.labels || [];

    // Ensure all loaded ingredients have nutriscore_score resolved and clean up deprecated fields
    if (currentRecipe.zutaten) {
        currentRecipe.zutaten.forEach(z => {
            if (z.nutriscore_score === undefined || z.nutriscore_score === null) {
                const letter = z.nutriScoreLetter || 
                               z.nutriscore_grade || 
                               (z.nutriScoreValue !== undefined && z.nutriScoreValue !== null ? scoreToLetter(z.nutriScoreValue) : null);
                if (letter) {
                    const upper = letter.toUpperCase();
                    z.nutriscore_score = upper === 'A' ? -5 : (upper === 'B' ? 0 : (upper === 'C' ? 5 : (upper === 'D' ? 15 : (upper === 'E' ? 25 : null))));
                } else {
                    z.nutriscore_score = null;
                }
            }
            // Entferne redundante Alt-Felder aus dem Speicherobjekt
            delete z.nutriScoreLetter;
            delete z.nutriScoreValue;
            delete z.nutriscore_grade;
        });
    }

    document.getElementById('rv-titel').textContent = currentRecipe.titel;
    document.getElementById('rv-kurzbeschreibung').textContent = currentRecipe.kurzbeschreibung;
    document.getElementById('rv-kalorien').textContent = currentRecipe.kalorien;
    const portionen = Math.max(1, currentRecipe.portionen || 1);
    document.getElementById('rv-kosten').textContent = (currentRecipe.kosten / portionen).toFixed(2);
    document.getElementById('rv-dauer').textContent = formatDuration(currentRecipe.dauer);
    document.getElementById('rv-portionen').textContent = currentPortion;
    applyNutriScore(currentRecipe.nutriScore);

    updateNutritionDisplay(currentRecipe);
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);
    renderPreparationEditor(currentRecipe);
    renderLabels(currentRecipe.labels);

    // Event Listener für Always-Editable Felder
    ['rv-titel', 'rv-kurzbeschreibung'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.oninput = () => triggerAutosave();
        }
    });
}


// ============================================================
// AUTOSAVE ENGINE (Debounced)
// ============================================================
function triggerAutosave() {
    if (!isEditor) return;
    if (autosaveTimeout) clearTimeout(autosaveTimeout);

    // Lokales Update sofort (für UI Konsistenz)
    syncAllToState();

    // WICHTIG: Sofort lokal speichern, damit Navigieren (Zurück-Button) oder ein Seiten-Reload
    // die Änderungen (wie neue Labels) nicht vergisst!
    if (currentRecipe && currentRecipe.id) {
        recipes[currentRecipe.id] = currentRecipe;
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));
    }

    // Nach 5 Minuten an Firebase senden (Wunsch des Users)
    autosaveTimeout = setTimeout(() => {
        saveRecipeToFirebase(currentRecipe);
    }, 5 * 60 * 1000);
}

function saveCurrentRecipeImmediately() {
    if (!isEditor) return;
    if (autosaveTimeout) clearTimeout(autosaveTimeout);
    if (currentRecipe && currentRecipe.id) {
        syncAllToState();
        recipes[currentRecipe.id] = currentRecipe;
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));
        saveRecipeToFirebase(currentRecipe);
    }
}

function syncAllToState() {
    if (!currentRecipe) return;
    
    currentRecipe.lastUpdated = Date.now();
    
    const titelEl = document.getElementById('rv-titel');
    const descEl = document.getElementById('rv-kurzbeschreibung');
    const kcalEl = document.getElementById('rv-kalorien');
    const dauerEl = document.getElementById('rv-dauer');
    const nutriEl = document.getElementById('rv-nutriscore');

    currentRecipe.titel = titelEl ? titelEl.textContent.trim() : (currentRecipe.titel || '');
    currentRecipe.kurzbeschreibung = descEl ? descEl.textContent.trim() : (currentRecipe.kurzbeschreibung || '');
    currentRecipe.kalorien = kcalEl ? (parseFloat(kcalEl.textContent) || 0) : (currentRecipe.kalorien || 0);
    currentRecipe.dauer = currentRecipe.dauer || 0;

    // Nutri-Score aus DOM zurücklesen (data-score Attribut)
    if (nutriEl && nutriEl.dataset.score) {
        currentRecipe.nutriScore = nutriEl.dataset.score;
    }

    syncIngredientsFromDOM();
    syncPreparationToMarkdown();

    // Nährwerte neu kalkulieren
    recalculateRecipeNutrition(currentRecipe);
    recalculateRecipeCost(currentRecipe);
    updateNutritionDisplay(currentRecipe);

    // Nutri-Score UI aktualisieren (nach Neuberechnung)
    applyNutriScore(currentRecipe.nutriScore);
}

// ============================================================
// PORTION SETTINGS MODAL
// ============================================================
function openPortionModal() {
    if (!requireEditor()) return;
    document.getElementById('manual-portion-input').value = currentRecipe.portionen;
    document.getElementById('portion-settings-modal').style.display = 'flex';
}

function closePortionModal() {
    document.getElementById('portion-settings-modal').style.display = 'none';
}

function saveManualPortions() {
    const newVal = parseInt(document.getElementById('manual-portion-input').value) || 1;
    currentRecipe.portionen = newVal;
    basePortion = newVal;
    currentPortion = newVal;
    document.getElementById('rv-portionen').textContent = currentPortion;

    recalculateRecipeCost(currentRecipe); // Re-calculate cost & update Cost/Portion badge
    updateNutritionDisplay(currentRecipe);
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);

    closePortionModal();
    saveRecipeToFirebase(currentRecipe);
}

// ============================================================
// DURATION SETTINGS MODAL
// ============================================================
function openDurationModal() {
    if (!requireEditor()) return;
    const totalMinutes = currentRecipe.dauer || 0;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    
    document.getElementById('manual-duration-hours').value = hours > 0 ? hours : '';
    document.getElementById('manual-duration-minutes').value = minutes > 0 ? minutes : '';
    document.getElementById('duration-settings-modal').style.display = 'flex';
}

function closeDurationModal() {
    document.getElementById('duration-settings-modal').style.display = 'none';
}

function saveManualDuration() {
    const hours = parseInt(document.getElementById('manual-duration-hours').value) || 0;
    const minutes = parseInt(document.getElementById('manual-duration-minutes').value) || 0;
    
    const totalMinutes = (hours * 60) + minutes;
    currentRecipe.dauer = totalMinutes;
    
    const dauerEl = document.getElementById('rv-dauer');
    if (dauerEl) {
        dauerEl.textContent = formatDuration(totalMinutes);
    }
    
    closeDurationModal();
    saveCurrentRecipeImmediately();
}

// ============================================================
// INGREDIENT DETAIL MODAL
// ============================================================
function openIngredientModal(index) {
    selectedIngredientIndex = index;
    const z = currentRecipe.zutaten[index];
    document.getElementById('modal-ingredient-name').textContent = z.name;
    document.getElementById('mi-barcode').value = z.barcode || '';
    document.getElementById('mi-nutriscore').value = scoreToLetter(z.nutriscore_score) || '';

    const nw = z.naehrwerte || {};
    document.getElementById('mi-kcal').value = nw['energy-kcal_100g'] || 0;
    document.getElementById('mi-proteins').value = nw['proteins_100g'] || 0;
    document.getElementById('mi-fat').value = nw['fat_100g'] || 0;
    document.getElementById('mi-carbs').value = nw['carbohydrates_100g'] || 0;
    document.getElementById('mi-saturated-fat').value = nw['saturated-fat_100g'] || 0;
    document.getElementById('mi-sugars').value = nw['sugars_100g'] || 0;
    document.getElementById('mi-fiber').value = nw['fiber_100g'] || 0;
    document.getElementById('mi-salt').value = nw['salt_100g'] || 0;
    const qty = parseFloat(z.product_quantity) || 0;
    document.getElementById('mi-product-quantity').value = qty || '';

    const convQty = qty > 0 ? qty : 1000;
    const packagePrice = (z.preisProKg || 0) * (convQty / 1000);
    document.getElementById('mi-preis').value = packagePrice ? packagePrice.toFixed(2) : '0';

    // Dynamisches Feld für Stückgewicht
    let stkField = document.getElementById('mi-stk-grams-container');
    if (!stkField) {
        const grid = document.querySelector('.modal-nutrition-grid');
        stkField = document.createElement('div');
        stkField.id = 'mi-stk-grams-container';
        stkField.className = 'modal-field';
        stkField.innerHTML = `
            <label>Stückgewicht (g)</label>
            <input type="number" id="mi-stk-grams" step="1">
        `;
        grid.appendChild(stkField);
    }

    if (z.einheit === 'Stk.') {
        stkField.style.display = 'block';
        document.getElementById('mi-stk-grams').value = z.stkInGrams || 100;
    } else {
        stkField.style.display = 'none';
    }

    document.getElementById('ingredient-detail-modal').style.display = 'flex';
}

function closeIngredientModal() {
    document.getElementById('ingredient-detail-modal').style.display = 'none';
}

function saveIngredientDetail() {
    if (selectedIngredientIndex < 0) return;
    const z = currentRecipe.zutaten[selectedIngredientIndex];
    if (!z.naehrwerte) z.naehrwerte = {};

    const barcodeVal = document.getElementById('mi-barcode').value.trim();
    z.barcode = barcodeVal ? barcodeVal.replace(/[\.\#\$\[\]\/]/g, '_') : null;

    const nutriVal = document.getElementById('mi-nutriscore').value.trim().toUpperCase();
    z.nutriscore_score = ['A', 'B', 'C', 'D', 'E'].includes(nutriVal)
        ? (nutriVal === 'A' ? -5 : (nutriVal === 'B' ? 0 : (nutriVal === 'C' ? 5 : (nutriVal === 'D' ? 15 : 25))))
        : null;

    z.naehrwerte['energy-kcal_100g'] = parseFloat(document.getElementById('mi-kcal').value) || 0;
    z.naehrwerte['proteins_100g'] = parseFloat(document.getElementById('mi-proteins').value) || 0;
    z.naehrwerte['fat_100g'] = parseFloat(document.getElementById('mi-fat').value) || 0;
    z.naehrwerte['carbohydrates_100g'] = parseFloat(document.getElementById('mi-carbs').value) || 0;
    z.naehrwerte['saturated-fat_100g'] = parseFloat(document.getElementById('mi-saturated-fat').value) || 0;
    z.naehrwerte['sugars_100g'] = parseFloat(document.getElementById('mi-sugars').value) || 0;
    z.naehrwerte['fiber_100g'] = parseFloat(document.getElementById('mi-fiber').value) || 0;
    z.naehrwerte['salt_100g'] = parseFloat(document.getElementById('mi-salt').value) || 0;

    const qty = parseFloat(document.getElementById('mi-product-quantity').value) || 0;
    z.product_quantity = qty > 0 ? qty : null;

    const packagePrice = parseFloat(document.getElementById('mi-preis').value) || 0;
    const convQty = qty > 0 ? qty : 1000;
    z.preisProKg = (packagePrice / convQty) * 1000;

    const stkInput = document.getElementById('mi-stk-grams');
    if (stkInput && z.einheit === 'Stk.') {
        z.stkInGrams = parseFloat(stkInput.value) || 100;
    }

    closeIngredientModal();
    recalculateRecipeNutrition(currentRecipe);
    recalculateRecipeCost(currentRecipe);
    updateNutritionDisplay(currentRecipe);
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);

    // Selbstlernende Datenbank: Manuell eingetragene Barcodes global in Firebase registrieren
    if (z.barcode && !z.barcode.startsWith('manual-')) {
        const globalProductData = {
            product_name: z.name,
            brands: z.brands || '',
            'energy-kcal_100g': z.naehrwerte['energy-kcal_100g'] || 0,
            'proteins_100g': z.naehrwerte['proteins_100g'] || 0,
            'fat_100g': z.naehrwerte['fat_100g'] || 0,
            'carbohydrates_100g': z.naehrwerte['carbohydrates_100g'] || 0,
            'saturated-fat_100g': z.naehrwerte['saturated-fat_100g'] || 0,
            'sugars_100g': z.naehrwerte['sugars_100g'] || 0,
            'fiber_100g': z.naehrwerte['fiber_100g'] || 0,
            'salt_100g': z.naehrwerte['salt_100g'] || 0,
            product_quantity: z.product_quantity || null,
            preisProKg: z.preisProKg || null,
            nutriScoreLetter: z.nutriScoreLetter || null,
            nutriscore_grade: z.nutriScoreLetter ? z.nutriScoreLetter.toLowerCase() : null,
            nutriscore_score: z.nutriScoreLetter === 'A' ? -5 : (z.nutriScoreLetter === 'B' ? 0 : (z.nutriScoreLetter === 'C' ? 5 : (z.nutriScoreLetter === 'D' ? 15 : (z.nutriScoreLetter === 'E' ? 25 : null))))
        };

        // Direkt unter Barcode abspeichern (Firebase-Suche greift automatisch darauf zu)
        dbFetch(`${FIREBASE_URL}/${z.barcode}.json`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(globalProductData)
        }).then(res => {
            if (res.ok) console.log(`Produkt ${z.barcode} global unter Barcode registriert.`);
        }).catch(err => console.warn("Fehler beim globalen Produkt-Registrieren:", err));
    }
    saveCurrentRecipeImmediately();
}

function deleteIngredient(index) {
    currentRecipe.zutaten.splice(index, 1);
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);
    saveCurrentRecipeImmediately();
}


// ============================================================
// MARKDOWN TOGGLE
// ============================================================
function switchToEditor() {
    document.getElementById('md-rendered').style.display = 'none';
    document.getElementById('md-editor').style.display = '';
    document.getElementById('md-editor').value = currentRecipe.beschreibung;
    mdShowingEditor = true;
    const btn = document.getElementById('btn-md-toggle');
    btn.innerHTML = '<i data-feather="eye"></i> Vorschau';
    if (typeof feather !== 'undefined') feather.replace();
}

function switchToRendered() {
    const mdText = document.getElementById('md-editor').value;
    currentRecipe.beschreibung = mdText;
    document.getElementById('md-editor').style.display = 'none';
    document.getElementById('md-rendered').style.display = '';
    renderMarkdown(mdText);
    mdShowingEditor = false;
    const btn = document.getElementById('btn-md-toggle');
    btn.innerHTML = '<i data-feather="edit-3"></i> Bearbeiten';
    if (typeof feather !== 'undefined') feather.replace();
}

// ============================================================
// ADD INGREDIENT (Manuell)
// ============================================================
function addIngredient() {
    currentRecipe.zutaten.push({
        menge: 0,
        einheit: 'g',
        name: ''
    });
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);

    // Focus auf die neue Zutat (Name Feld)
    setTimeout(() => {
        const items = document.querySelectorAll('.zutaten-list .zutat-item');
        const lastItem = items[items.length - 1];
        const nameField = lastItem.querySelector('.zutat-name');
        if (nameField) {
            nameField.focus();
        }
    }, 50);
    saveCurrentRecipeImmediately();
}



// ============================================================
// CAMERA BARCODE SCANNER LOGIC (Hybrid: Native + zxing-wasm)
// ============================================================
let cameraStream = null;
let scannerLoopId = null;
let nativeBarcodeDetector = null;
let videoDevices = [];
let currentDeviceIndex = 0;

if ('BarcodeDetector' in window) {
    BarcodeDetector.getSupportedFormats()
        .then(formats => {
            if (formats.includes('ean_13') || formats.includes('ean_8')) {
                nativeBarcodeDetector = new BarcodeDetector({ formats: ['ean_13', 'ean_8'] });
                console.log('Nativer BarcodeDetector aktiviert (unterstützt EAN).');
            } else {
                console.log('Nativer BarcodeDetector unterstützt kein EAN. Nutze Fallback.');
            }
        })
        .catch(e => console.warn('Fehler bei Überprüfung der Barcode-Formate', e));
}

// Lädt zxing-wasm nur, wenn der Browser keinen eigenen Barcode-Scanner hat
function loadBarcodeFallback() {
    if (window.zxingReadBarcodes || document.getElementById('zxing-script')) return;
    const script = document.createElement('script');
    script.id = 'zxing-script';
    script.src = 'vendor/zxing-reader.js';
    script.onload = () => {
        ZXingWASM.prepareZXingModule({
            overrides: { locateFile: (file, prefix) => file.endsWith('.wasm') ? 'vendor/zxing_reader.wasm' : prefix + file }
        });
        window.zxingReadBarcodes = ZXingWASM.readBarcodes;
    };
    script.onerror = () => {
        script.remove();
        console.error('Fehler beim Laden von zxing-wasm');
    };
    document.head.appendChild(script);
}

async function startCameraScanner() {
    const video = document.getElementById('barcode-video');
    const scannerLine = document.getElementById('scanner-line');
    if (!video) return;

    if (!nativeBarcodeDetector) loadBarcodeFallback();

    try {
        let constraints;
        if (videoDevices.length > 0) {
            constraints = {
                video: {
                    deviceId: { exact: videoDevices[currentDeviceIndex].deviceId },
                    advanced: [{ focusMode: 'continuous' }, { zoom: 2.0 }]
                }
            };
            cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
            video.srcObject = cameraStream;
        } else {
            // Erster Start: Rückseitenkamera (Hauptkamera) bevorzugen um Berechtigung zu erhalten
            constraints = {
                video: {
                    facingMode: 'environment',
                    advanced: [{ focusMode: 'continuous' }, { zoom: 2.0 }]
                }
            };
            cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
            video.srcObject = cameraStream;

            // enumerateDevices aufrufen, da Berechtigung nun erteilt ist
            const allDevices = await navigator.mediaDevices.enumerateDevices();
            const rawDevices = allDevices.filter(device => device.kind === 'videoinput');
            
            // Duplikate über die deviceId herausfiltern
            const seen = new Set();
            videoDevices = rawDevices.filter(d => {
                if (!d.deviceId) return false;
                if (seen.has(d.deviceId)) return false;
                seen.add(d.deviceId);
                return true;
            });

            if (videoDevices.length > 0) {
                // Such-Priorität:
                // 1. Label enthält die Ziffer "0" (z.B. "camera 0")
                // 2. Label enthält "back", "rear" oder "environment"
                // 3. Fallback: Erstes Element (Index 0)
                let preferredIndex = -1;

                // 1. Suche nach "0" im Label
                preferredIndex = videoDevices.findIndex(d => {
                    const label = (d.label || '').toLowerCase();
                    return label.includes('0');
                });

                // 2. Suche nach "back", "rear" oder "environment"
                if (preferredIndex === -1) {
                    preferredIndex = videoDevices.findIndex(d => {
                        const label = (d.label || '').toLowerCase();
                        return label.includes('back') || label.includes('rear') || label.includes('environment');
                    });
                }

                // 3. Fallback: Erstes Gerät
                if (preferredIndex === -1) {
                    preferredIndex = 0;
                }

                // Prüfen, welche Kamera der Browser gestartet hat
                const activeTrack = cameraStream.getVideoTracks()[0];
                let activeDeviceId = null;
                if (activeTrack) {
                    const settings = activeTrack.getSettings();
                    activeDeviceId = settings.deviceId;
                }

                const targetDevice = videoDevices[preferredIndex];
                if (activeDeviceId && targetDevice && activeDeviceId !== targetDevice.deviceId) {
                    // Der Browser hat eine andere Kamera als unsere Wunschkamera geöffnet.
                    // Wir stoppen den aktuellen Stream und starten die Wunschkamera über ihre ID.
                    cameraStream.getTracks().forEach(track => track.stop());
                    cameraStream = null;

                    currentDeviceIndex = preferredIndex;
                    constraints = {
                        video: {
                            deviceId: { exact: targetDevice.deviceId },
                            advanced: [{ focusMode: 'continuous' }, { zoom: 2.0 }]
                        }
                    };
                    cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
                    video.srcObject = cameraStream;
                } else {
                    // Wunschkamera läuft bereits oder wir können sie nicht vergleichen
                    currentDeviceIndex = preferredIndex;
                }
            }
        }

        // Warten bis Metadaten geladen sind um das Video abzuspielen
        await new Promise(resolve => {
            video.onloadedmetadata = () => {
                resolve();
            };
        });

        await video.play();

        if (scannerLine) scannerLine.style.display = 'block';

        scanLoop();
    } catch (err) {
        console.error('Kamera-Zugriffsfehler:', err);
        const errMsg = err && err.message ? err.message : String(err);
        if (errMsg.includes('Permission') || errMsg.includes('NotAllowed')) {
            showToast('Kamerazugriff verweigert', 'Bitte erlaube den Kamerazugriff im Browser.', true);
        } else {
            showToast('Kamerafehler', 'Kamera konnte nicht gestartet werden.', true);
        }
        stopCameraScanner();
    }
}

async function scanLoop() {
    if (!cameraStream) return;

    if (scanCooldown) {
        scannerLoopId = requestAnimationFrame(scanLoop);
        return;
    }

    const video = document.getElementById('barcode-video');
    const canvas = document.getElementById('barcode-canvas');

    if (video.readyState === video.HAVE_ENOUGH_DATA) {
        try {
            let barcodeFound = null;

            if (nativeBarcodeDetector) {
                // Priorität 1: Native Hardware-Beschleunigung
                const barcodes = await nativeBarcodeDetector.detect(video);
                if (barcodes.length > 0) {
                    barcodeFound = barcodes[0].rawValue;
                }
            }

            if (!barcodeFound && window.zxingReadBarcodes) {
                // Priorität 2: zxing-wasm Fallback (iPad/Safari oder wenn Nativ versagt)
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

                const results = await window.zxingReadBarcodes(imageData, {
                    tryHarder: true
                });

                if (results && results.length > 0) {
                    barcodeFound = results[0].text;
                }
            }

            if (barcodeFound) {
                console.log('Barcode erkannt:', barcodeFound);
                scanCooldown = true;
                setTimeout(() => { scanCooldown = false; }, 2000);

                // Für Debugging: Barcode in das Suchfeld eintragen, damit der Nutzer sieht, was gelesen wurde
                const searchInput = document.getElementById('ingredient-search-input');
                if (searchInput) searchInput.value = barcodeFound;

                // Kamera läuft weiter, Lookup wird asynchron gestartet
                handleBarcodeLookup(barcodeFound);
            }
        } catch (err) {
            // Frame-Fehler ignorieren
        }
    }

    scannerLoopId = requestAnimationFrame(scanLoop);
}

function stopCameraScanner() {
    const scannerLine = document.getElementById('scanner-line');
    if (scannerLine) scannerLine.style.display = 'none';

    if (scannerLoopId) {
        cancelAnimationFrame(scannerLoopId);
        scannerLoopId = null;
    }

    if (cameraStream) {
        cameraStream.getTracks().forEach(track => track.stop());
        cameraStream = null;
    }

    const video = document.getElementById('barcode-video');
    if (video) {
        video.srcObject = null;
    }
}

async function switchCamera() {
    if (videoDevices.length <= 1) {
        showToast('Info', 'Keine weiteren Kameras zum Umschalten gefunden.', false);
        return;
    }
    stopCameraScanner();
    currentDeviceIndex = (currentDeviceIndex + 1) % videoDevices.length;
    await startCameraScanner();
}

// ============================================================
// BARCODE LOOKUP MODAL ENGINE
// ============================================================
async function handleBarcodeLookup(barcode) {
    let cleanBarcode = barcode.trim().replace(/[\.\#\$\[\]\/]/g, '_');
    if (!cleanBarcode) return;

    // 1. Cache-Treffer? → sofortige Antwort (0ms Latenz)
    if (productCache[cleanBarcode] !== undefined) {
        const cached = productCache[cleanBarcode];
        if (!cached) {
            showToast('Nicht gefunden', `Barcode ${cleanBarcode} ist nicht in der Datenbank.`, true);
            return;
        }
        addIngredientFromData(cleanBarcode, cached);
        return;
    }

    const spinner = document.getElementById('barcode-loading-spinner');
    if (spinner) spinner.style.display = 'flex';

    try {
        const response = await dbFetch(`${FIREBASE_URL}/${cleanBarcode}.json`);
        if (!response.ok) throw new Error('Firebase-Verbindung fehlgeschlagen');

        const data = await response.json();
        if (spinner) spinner.style.display = 'none';

        // Ergebnis im Cache speichern (auch null, damit wir es nicht nochmal anfragen)
        productCache[cleanBarcode] = data || null;

        if (!data) {
            showToast('Nicht gefunden', `Barcode ${cleanBarcode} ist nicht in der Datenbank.`, true);
            return;
        }

        addIngredientFromData(cleanBarcode, data);

    } catch (error) {
        console.error('Barcode lookup error:', error);
        if (spinner) spinner.style.display = 'none';
        showToast('Fehler', 'Verbindung zur Produktdatenbank fehlgeschlagen.', true);
    }
}

// Zutat aus Firebase-Daten aufbauen und zur Liste hinzufügen
// Kamera und Modal bleiben offen!
function addIngredientFromData(cleanBarcode, data) {
    // Verhindere mehrfaches Hinzufügen desselben Produkts und unterdrücke das Popup
    if (cleanBarcode && currentRecipe.zutaten.some(z => z.barcode === cleanBarcode)) {
        return;
    }

    const title = data.product_name || 'Unbekanntes Produkt';
    const brand = data.brands || '';
    const displayName = brand ? `${title} (${brand})` : title;

    showToast('Hinzugefügt!', displayName);

    const naehrwerte = {
        'energy-kcal_100g': parseFloat(data['energy-kcal_100g']) || 0,
        'fat_100g': parseFloat(data['fat_100g']) || 0,
        'saturated-fat_100g': parseFloat(data['saturated-fat_100g']) || 0,
        'carbohydrates_100g': parseFloat(data['carbohydrates_100g']) || 0,
        'sugars_100g': parseFloat(data['sugars_100g']) || 0,
        'fiber_100g': parseFloat(data['fiber_100g']) || 0,
        'proteins_100g': parseFloat(data['proteins_100g']) || 0,
        'salt_100g': parseFloat(data['salt_100g']) || 0
    };

    const rawScore = data.nutriscore_score !== undefined && data.nutriscore_score !== null
        ? data.nutriscore_score
        : (data.nutriScoreValue !== undefined && data.nutriScoreValue !== null ? data.nutriScoreValue : null);

    let score = rawScore !== null ? parseFloat(rawScore) : null;
    if (score === null) {
        const letter = data.nutriScoreLetter || data.nutriscore_grade;
        if (letter) {
            const upper = letter.toUpperCase();
            score = upper === 'A' ? -5 : (upper === 'B' ? 0 : (upper === 'C' ? 5 : (upper === 'D' ? 15 : (upper === 'E' ? 25 : null))));
        }
    }

    currentRecipe.zutaten.push({
        menge: 100,
        einheit: 'g',
        name: title,
        barcode: cleanBarcode,
        naehrwerte: naehrwerte,
        nutriscore_score: score,
        product_quantity: parseFloat(data.product_quantity) || null,
        preisProKg: parseFloat(data.preisProKg) || null,
        brands: brand
    });

    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);
    saveCurrentRecipeImmediately();
}


// ============================================================
// HILFSFUNKTION: CASE-INSENSITIVE DIREKTSUCHE IN FIREBASE (0% DUPLIKATION)
// ============================================================
async function searchFirebaseByProductName(rawQuery, limit = 20) {
    const cleanQuery = rawQuery.trim().replace(/[.#$[\]/]/g, '_');
    if (cleanQuery.length < 2) return [];

    // Erstelle 4 gängige Casing-Variationen für eine hervorragende Case-Insensitivity
    const v1 = cleanQuery.toLowerCase();
    const v2 = cleanQuery.charAt(0).toUpperCase() + cleanQuery.slice(1).toLowerCase();
    const v3 = cleanQuery.toUpperCase();
    const v4 = cleanQuery.replace(/\b\w/g, c => c.toUpperCase()); // Title Case ("Bio Lachs")

    const variations = Array.from(new Set([v1, v2, v3, v4]));

    const fetchPromises = variations.map(async (v) => {
        const endVal = v + '\uf8ff';
        const url = `${FIREBASE_URL}/.json?orderBy="product_name"&startAt=${encodeURIComponent(JSON.stringify(v))}&endAt=${encodeURIComponent(JSON.stringify(endVal))}&limitToFirst=${limit}`;
        try {
            const res = await dbFetch(url);
            if (res.ok) {
                const data = await res.json();
                if (data && typeof data === 'object') {
                    // Firebase liefert { "barcode1": { ... }, "barcode2": { ... } }
                    return Object.entries(data).map(([barcode, details]) => {
                        if (details && typeof details === 'object') {
                            return {
                                barcode: barcode,
                                product_name: details.product_name || '',
                                brands: details.brands || '',
                                ...details
                            };
                        }
                        return null;
                    }).filter(item => item !== null);
                }
            }
        } catch (err) {
            console.warn(`Firebase-Suche für Variation "${v}" fehlgeschlagen:`, err);
        }
        return [];
    });

    try {
        const resultsArray = await Promise.all(fetchPromises);
        // Zusammenführen und nach Barcode deduplizieren
        const fbMap = new Map();
        resultsArray.flat().forEach(item => {
            if (item && item.barcode) {
                fbMap.set(item.barcode, item);
            }
        });
        return Array.from(fbMap.values());
    } catch (err) {
        console.error("Fehler bei der parallelen Suche:", err);
        return [];
    }
}

// ============================================================
// PRODUKTNAME-SUCHE (Ingredient Search mit Dropdown)
// ============================================================
function setupIngredientSearch() {
    const input = document.getElementById('ingredient-search-input');
    const resultsEl = document.getElementById('ingredient-search-results');
    if (!input || !resultsEl) return;

    // Reset beim Öffnen
    input.value = '';
    resultsEl.style.display = 'none';
    resultsEl.innerHTML = '';

    // Feather Icon nachladen
    if (typeof feather !== 'undefined') feather.replace();

    const doSearch = debounce(async (rawQuery) => {
        if (rawQuery.length < 2) {
            resultsEl.style.display = 'none';
            return;
        }

        const cacheKey = rawQuery.toLowerCase();

        // Cache-Treffer → sofortige Anzeige
        if (ingredientSearchCache[cacheKey] !== undefined) {
            renderIngredientResults(ingredientSearchCache[cacheKey], resultsEl);
            return;
        }

        // Ladeindikator
        resultsEl.innerHTML = '<div class="ingredient-dropdown-item ingredient-dropdown-info">Suche…</div>';
        resultsEl.style.display = 'block';

        try {
            // 1. Hole lokale Kandidaten
            const candidates = getFuzzyCandidates();

            // 2. Hole Firebase-Kandidaten per Direktsuche (erhöhtes Limit)
            const fbItems = await searchFirebaseByProductName(rawQuery, 100);

            // 3. Zusammenführen und Duplikate filtern
            const merged = [...fbItems];
            const seenBarcodes = new Set(fbItems.map(item => item.barcode));
            const seenNames = new Set(fbItems.map(item => (item.product_name || '').toLowerCase().trim()));

            candidates.forEach(cand => {
                const isManual = cand.barcode && cand.barcode.startsWith('manual-');
                if (isManual) {
                    const candName = cand.product_name.toLowerCase().trim();
                    if (!seenNames.has(candName)) {
                        merged.push(cand);
                        seenNames.add(candName);
                    }
                } else {
                    if (!seenBarcodes.has(cand.barcode)) {
                        merged.push(cand);
                        seenBarcodes.add(cand.barcode);
                    }
                }
            });

            // 4. Ähnlichkeit berechnen und sortieren
            const scored = merged.map(item => {
                const name = item.product_name || '';
                const score = getFuzzyMatchScore(name, rawQuery);
                return { item, score };
            });

            // Filter auf vernünftige Übereinstimmung (Score >= 0.35)
            const filtered = scored.filter(entry => entry.score >= 0.35);

            // Sortieren: Erst nach Match-Güte (Bucket 1=Exzellent, 2=Gut, 3=Schwach), dann nach Rank absteigend, dann nach Score absteigend
            filtered.sort((a, b) => {
                const getBucket = (score) => {
                    if (score >= 0.8) return 1;
                    if (score >= 0.5) return 2;
                    return 3;
                };
                const bucketA = getBucket(a.score);
                const bucketB = getBucket(b.score);
                if (bucketA !== bucketB) {
                    return bucketA - bucketB; // Bessere Übereinstimmung (niedrigerer Bucket) zuerst
                }
                const rankA = getIngredientRank(a.item);
                const rankB = getIngredientRank(b.item);
                if (rankB !== rankA) {
                    return rankB - rankA;
                }
                return b.score - a.score;
            });

            // Nimm die Top 10 Ergebnisse
            const finalItems = filtered.slice(0, 10).map(entry => entry.item);

            ingredientSearchCache[cacheKey] = finalItems;
            renderIngredientResults(finalItems, resultsEl);

        } catch (err) {
            console.error('Ingredient search error:', err);
            resultsEl.innerHTML = '<div class="ingredient-dropdown-item ingredient-dropdown-info">Verbindungsfehler — bitte Barcode nutzen.</div>';
            resultsEl.style.display = 'block';
        }
    }, 300);

    input.addEventListener('input', (e) => doSearch(e.target.value.trim()));

    // Dropdown schließen bei Klick außerhalb
    document.addEventListener('click', (e) => {
        if (!input.contains(e.target) && !resultsEl.contains(e.target)) {
            resultsEl.style.display = 'none';
        }
    }, { capture: false });
}

function getIngredientCheckmark(item) {
    if (!item) return '';

    // Bedingung 2: Hat Preis und Produktgröße/Menge (Haken mit Kreis)
    const hasPriceAndProduct = (item.preisProKg !== undefined && item.preisProKg !== null && item.preisProKg > 0) &&
                               (item.product_quantity !== undefined && item.product_quantity !== null && item.product_quantity > 0);

    // Bedingung 1: Parameter-Zählung (normaler Haken bei > 4 Parametern)
    let paramCount = 0;
    const fieldsToCount = [
        'product_name',
        'brands',
        'barcode',
        'product_quantity',
        'preisProKg',
        'energy-kcal_100g',
        'proteins_100g',
        'fat_100g',
        'carbohydrates_100g',
        'saturated-fat_100g',
        'sugars_100g',
        'fiber_100g',
        'salt_100g'
    ];

    fieldsToCount.forEach(field => {
        if (item[field] !== undefined && item[field] !== null && item[field] !== '') {
            paramCount++;
        }
    });

    // Nutri-Score (verschiedene Feld-Variationen) als 1 logischen Parameter zählen
    const hasNutriscore = (item.nutriscore_score !== undefined && item.nutriscore_score !== null && item.nutriscore_score !== '') ||
                          (item.nutriScoreLetter !== undefined && item.nutriScoreLetter !== null && item.nutriScoreLetter !== '') ||
                          (item.nutriscore_grade !== undefined && item.nutriscore_grade !== null && item.nutriscore_grade !== '');
    if (hasNutriscore) {
        paramCount++;
    }

    if (hasPriceAndProduct) {
        return ` <span class="ingredient-checkmark circle-check" style="color: #1da1f2; margin-left: 4px; display: inline-flex; align-items: center; vertical-align: middle;">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="feather feather-check-circle" style="vertical-align: middle;"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>
        </span>`;
    } else if (paramCount > 4) {
        return ` <span class="ingredient-checkmark simple-check" style="color: #1da1f2; margin-left: 4px; display: inline-flex; align-items: center; vertical-align: middle;">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="feather feather-check" style="vertical-align: middle;"><polyline points="20 6 9 17 4 12"></polyline></svg>
        </span>`;
    }

    return '';
}

function getIngredientRank(item) {
    if (!item) return 0;
    
    const hasPriceAndProduct = (item.preisProKg !== undefined && item.preisProKg !== null && item.preisProKg > 0) &&
                               (item.product_quantity !== undefined && item.product_quantity !== null && item.product_quantity > 0);
    if (hasPriceAndProduct) return 2;

    let paramCount = 0;
    const fieldsToCount = [
        'product_name', 'brands', 'barcode', 'product_quantity', 'preisProKg',
        'energy-kcal_100g', 'proteins_100g', 'fat_100g', 'carbohydrates_100g',
        'saturated-fat_100g', 'sugars_100g', 'fiber_100g', 'salt_100g'
    ];
    fieldsToCount.forEach(field => {
        if (item[field] !== undefined && item[field] !== null && item[field] !== '') {
            paramCount++;
        }
    });

    const hasNutriscore = (item.nutriscore_score !== undefined && item.nutriscore_score !== null && item.nutriscore_score !== '') ||
                          (item.nutriScoreLetter !== undefined && item.nutriScoreLetter !== null && item.nutriScoreLetter !== '') ||
                          (item.nutriscore_grade !== undefined && item.nutriscore_grade !== null && item.nutriscore_grade !== '');
    if (hasNutriscore) {
        paramCount++;
    }

    if (paramCount > 4) return 1;
    return 0;
}

function renderIngredientResults(items, resultsEl) {
    resultsEl.innerHTML = '';

    if (!items || items.length === 0) {
        resultsEl.innerHTML = '<div class="ingredient-dropdown-item ingredient-dropdown-info">Keine Treffer</div>';
        resultsEl.style.display = 'block';
        return;
    }

    items.forEach(item => {
        const div = document.createElement('div');
        div.className = 'ingredient-dropdown-item';
        const checkmark = getIngredientCheckmark(item);
        const brand = item.brands ? `<span class="ingredient-dropdown-brand">${escapeHtml(item.brands)}${checkmark}</span>` : (checkmark ? `<span class="ingredient-dropdown-brand">${checkmark}</span>` : '');
        const kcal = item['energy-kcal_100g'] != null ? `<span class="ingredient-dropdown-kcal">${escapeHtml(item['energy-kcal_100g'])} kcal</span>` : '';
        div.innerHTML = `<span class="ingredient-dropdown-name">${escapeHtml(item.product_name || '?')}</span>${brand}${kcal}`;

        div.addEventListener('click', async () => {
            resultsEl.style.display = 'none';
            
            let fullData = item;
            if (item.barcode && !item.barcode.startsWith('manual-') && item['fat_100g'] === undefined) {
                try {
                    const res = await dbFetch(`${FIREBASE_URL}/${item.barcode}.json`);
                    if (res.ok) {
                        const data = await res.json();
                        if (data) fullData = data;
                    }
                } catch (err) {
                    console.warn("Fehler beim Abrufen der Nährwerte:", err);
                }
            }
            
            productCache[item.barcode] = fullData;
            addIngredientFromData(item.barcode, fullData);
        });

        resultsEl.appendChild(div);
    });

    resultsEl.style.display = 'block';
}

// ============================================================
// DYNAMIC RECIPE RENDERING FOR OVERVIEW
// ============================================================
function renderRecipesList() {
    const listContainer = document.getElementById('recipes-list-container');
    if (!listContainer) return;

    listContainer.innerHTML = '';

    // Render active label filters badges
    const activeLabelsContainer = document.getElementById('active-label-filters-container');
    if (activeLabelsContainer) {
        if (activeLabelFilters.size === 0) {
            activeLabelsContainer.style.display = 'none';
        } else {
            activeLabelsContainer.style.display = 'flex';
            activeLabelsContainer.innerHTML = `<span style="font-size: 0.8rem; font-weight: 600; margin-right: 8px; color: var(--text-muted);">Aktive Filter:</span>`;
            activeLabelFilters.forEach(label => {
                const badge = document.createElement('div');
                badge.className = 'label-chip is-active';
                badge.style.display = 'inline-flex';
                badge.style.alignItems = 'center';
                badge.style.gap = '4px';
                badge.style.cursor = 'pointer';
                badge.style.fontSize = '0.75rem';
                badge.style.padding = '3px 8px';
                badge.style.borderRadius = '12px';
                badge.innerHTML = `
                    ${escapeHtml(label)}
                    <span class="remove-label" style="display: inline-flex; align-items: center;" title="Filter entfernen">
                        <i data-feather="x" style="width: 12px; height: 12px;"></i>
                    </span>
                `;
                badge.addEventListener('click', () => {
                    activeLabelFilters.delete(label);
                    renderRecipesList();
                    const modal = document.getElementById('labels-manage-modal');
                    if (modal && modal.style.display !== 'none') {
                        renderManageLabelsModal();
                    }
                });
                activeLabelsContainer.appendChild(badge);
            });
        }
    }

    let keys = Object.keys(recipes);

    // Dynamic agile filtering
    const filterPreis = document.getElementById('filter-preis')?.value || 'alle';
    if (filterPreis !== 'alle') {
        keys = keys.filter(key => {
            const recipe = recipes[key];
            const costPerPortion = recipe.kosten !== undefined && recipe.kosten !== null
                ? recipe.kosten / Math.max(1, recipe.portionen || 1)
                : 0;
            if (filterPreis === '€') return costPerPortion < 3;
            if (filterPreis === '€€') return costPerPortion >= 3 && costPerPortion < 6;
            if (filterPreis === '€€€') return costPerPortion >= 6;
            return true;
        });
    }

    const filterZeit = document.getElementById('filter-zeit')?.value || 'alle';
    if (filterZeit !== 'alle') {
        const maxTime = parseInt(filterZeit);
        keys = keys.filter(key => {
            const recipe = recipes[key];
            return (recipe.dauer || 0) <= maxTime;
        });
    }

    const filterKcal = document.getElementById('filter-kcal')?.value || 'alle';
    if (filterKcal !== 'alle') {
        keys = keys.filter(key => {
            const recipe = recipes[key];
            const per = getNutritionPerPortion(recipe);
            const kcalPerPortion = per['energy-kcal'] !== null && per['energy-kcal'] !== undefined
                ? per['energy-kcal']
                : (recipe.kalorien || 0);

            if (filterKcal === 'spargeltarzan') return kcalPerPortion < 300;
            if (filterKcal === 'medium') return kcalPerPortion >= 300 && kcalPerPortion < 700;
            if (filterKcal === 'foodkoma') return kcalPerPortion >= 700;
            return true;
        });
    }

    // Filter by selected labels (AND search logic)
    if (activeLabelFilters.size > 0) {
        keys = keys.filter(key => {
            const recipe = recipes[key];
            if (!recipe.labels || !Array.isArray(recipe.labels)) return false;
            return Array.from(activeLabelFilters).every(l => recipe.labels.includes(l));
        });
    }

    if (keys.length === 0) {
        listContainer.innerHTML = `
            <div style="grid-column: 1 / -1; text-align: center; color: var(--text-muted); padding: 40px var(--spacing-lg);">
                <p>Keine passenden Rezepte gefunden.</p>
            </div>
        `;
        return;
    }

    keys.forEach((key, index) => {
        const recipe = recipes[key];

        // Bento Grid Größenverteilung
        let sizeClass = 'size-sm';
        if (index === 0) sizeClass = 'size-lg';
        else if (index === 3) sizeClass = 'size-md';

        const card = document.createElement('div');
        card.className = `recipe-card ${sizeClass}`;
        card.dataset.id = recipe.id;

        let imgHtml = '';
        if (sizeClass === 'size-lg') {
            imgHtml = `<div class="recipe-card-img placeholder-img"></div>`;
        }

        const badgeHtml = index === 0 ? `<div class="recipe-badge">Beliebt</div>` : '';

        // Label Badges
        let labelsHtml = '';
        if (recipe.labels && recipe.labels.length > 0) {
            labelsHtml = `<div class="card-labels">` +
                recipe.labels.map(l => `<span class="card-label-badge">${escapeHtml(l)}</span>`).join('') +
                `</div>`;
        }

        const portionen = Math.max(1, recipe.portionen || 1);
        const costPerPortion = recipe.kosten !== undefined && recipe.kosten !== null
            ? (recipe.kosten / portionen).toFixed(2)
            : '—';

        card.innerHTML = `
            ${badgeHtml}
            ${imgHtml}
            <div class="recipe-card-info">
                ${labelsHtml}
                <h3>${escapeHtml(recipe.titel || 'Unbenanntes Rezept')}</h3>
                <p>${escapeHtml(recipe.kurzbeschreibung || 'Keine Beschreibung vorhanden')}</p>
                <span class="recipe-meta">
                    <i data-feather="clock"></i> ${formatDuration(recipe.dauer)} &bull; 🔥 ${escapeHtml(recipe.kalorien)} kcal &bull; 💶 ${costPerPortion} €
                </span>
            </div>
        `;

        card.addEventListener('click', () => {
            addToRecent(recipe.id);
            showRecipeView(recipe);
        });

        listContainer.appendChild(card);
    });

    if (typeof feather !== 'undefined') {
        feather.replace();
    }
}

// ============================================================
// RECENTLY VIEWED MANAGER
// ============================================================
function addToRecent(id) {
    recentRecipeIds = recentRecipeIds.filter(rid => rid !== id);
    recentRecipeIds.unshift(id);
    recentRecipeIds = recentRecipeIds.slice(0, 3);
    localStorage.setItem('recent_recipes', JSON.stringify(recentRecipeIds));
    updateRecentList();
}

function updateRecentList() {
    const recentContainer = document.querySelector('.recent-list');
    if (!recentContainer) return;

    recentContainer.innerHTML = '';

    if (recentRecipeIds.length === 0) {
        const saved = localStorage.getItem('recent_recipes');
        if (saved) {
            recentRecipeIds = JSON.parse(saved);
        }
    }

    // Säubere die Liste von IDs gelöschter Rezepte
    const originalLength = recentRecipeIds.length;
    recentRecipeIds = recentRecipeIds.filter(id => recipes[id]);
    if (recentRecipeIds.length !== originalLength) {
        localStorage.setItem('recent_recipes', JSON.stringify(recentRecipeIds));
    }

    let idsToRender = recentRecipeIds;
    if (idsToRender.length === 0) {
        idsToRender = Object.keys(recipes).filter(id => recipes[id]).slice(0, 3);
    }

    idsToRender.forEach(id => {
        const recipe = recipes[id];
        if (!recipe) return;

        let labelsHtml = '';
        if (recipe.labels && recipe.labels.length > 0) {
            labelsHtml = `<div class="card-labels">` +
                recipe.labels.map(l => `<span class="card-label-badge">${escapeHtml(l)}</span>`).join('') +
                `</div>`;
        }

        const item = document.createElement('div');
        item.className = 'recent-item';
        item.dataset.id = recipe.id;
        item.innerHTML = `
            <div class="recent-info">
                <span class="recent-title">${escapeHtml(recipe.titel || 'Unbenanntes Rezept')}</span>
                ${labelsHtml}
            </div>
        `;

        item.addEventListener('click', () => {
            addToRecent(recipe.id);
            showRecipeView(recipe);
        });

        recentContainer.appendChild(item);
    });
}

// ============================================================
// SEARCH ENGINE WITH INTERACTIVE DROPDOWN (DEBOUNCED)
// ============================================================
function setupSearch() {
    const searchInput = document.getElementById('recipe-search');
    const searchResults = document.getElementById('search-results');
    if (!searchInput || !searchResults) return;

    // Klone das Element um Event Listener Duplikate zu verhindern
    const newSearchInput = searchInput.cloneNode(true);
    searchInput.replaceWith(newSearchInput);

    // Debounce die Suche auf 200ms um Tipp-Verzögerungen komplett zu eliminieren!
    const performSearch = debounce((query) => {
        searchResults.innerHTML = '';

        if (query.length > 0) {
            const matches = Object.values(recipes).filter(r =>
                (r.titel || '').toLowerCase().includes(query) ||
                (r.kurzbeschreibung || '').toLowerCase().includes(query) ||
                (r.labels && r.labels.some(l => l.toLowerCase().includes(query)))
            );

            if (matches.length > 0) {
                matches.forEach(recipe => {
                    const item = document.createElement('div');
                    item.className = 'dropdown-item';
                    item.innerHTML = `<i data-feather="file-text" style="width:16px;height:16px;color:var(--text-muted)"></i><span>${escapeHtml(recipe.titel || 'Unbenanntes Rezept')}</span>`;

                    item.addEventListener('click', () => {
                        newSearchInput.value = '';
                        searchResults.style.display = 'none';
                        addToRecent(recipe.id);
                        showRecipeView(recipe);
                    });

                    searchResults.appendChild(item);
                });
                if (typeof feather !== 'undefined') feather.replace();
                searchResults.style.display = 'block';
            } else {
                searchResults.innerHTML = '<div class="dropdown-item" style="color:var(--text-muted);cursor:default">Keine Rezepte gefunden</div>';
                searchResults.style.display = 'block';
            }
        } else {
            searchResults.style.display = 'none';
        }
    }, 200);

    newSearchInput.addEventListener('input', (e) => {
        performSearch(e.target.value.toLowerCase().trim());
    });

    document.addEventListener('click', (e) => {
        if (!newSearchInput.contains(e.target) && !searchResults.contains(e.target)) {
            searchResults.style.display = 'none';
        }
    });
}

// ============================================================
// NAVIGATION LAYOUT CONTROLLER
// ============================================================
function showView(id) {
    const currentActiveView = ['main-view', 'recipes-view', 'recipe-view'].find(v => {
        const el = document.getElementById(v);
        return el && getComputedStyle(el).display !== 'none';
    });
    if (currentActiveView && currentActiveView !== id) {
        previousView = currentActiveView;
    }

    ['main-view', 'recipes-view', 'recipe-view'].forEach(v => {
        document.getElementById(v).style.display = (v === id) ? 'block' : 'none';
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (typeof feather !== 'undefined') feather.replace();

    // Re-render lists when returning to dashboard or overview to show latest labels/titles
    if (id === 'recipes-view') {
        renderRecipesList();
    } else if (id === 'main-view') {
        updateRecentList();
    }
}

function showRecipeView(recipeOrId) {
    const id = (recipeOrId && typeof recipeOrId === 'object') ? recipeOrId.id : recipeOrId;
    const recipe = recipes[id] || recipeOrId;
    showView('recipe-view');
    loadRecipe(recipe);
}

// ============================================================
// GLOBAL LABEL MANAGEMENT (New)
// ============================================================
function renderManageLabelsModal() {
    const container = document.getElementById('modal-labels-container');
    if (!container) return;

    // Sektions-Aktionen ein-/ausblenden
    const actionContainer = document.getElementById('labels-modal-actions');
    if (actionContainer) {
        actionContainer.style.display = labelsEditingMode ? 'flex' : 'none';
    }

    // Zerstöre alte SortableJS Instanzen
    if (labelSortables && labelSortables.length > 0) {
        labelSortables.forEach(s => {
            try { s.destroy(); } catch(e) {}
        });
    }
    labelSortables = [];
    if (sectionsSortable) {
        try { sectionsSortable.destroy(); } catch(e) {}
        sectionsSortable = null;
    }

    container.innerHTML = '';

    // Finde alle vergebenen Labels (aus allLabels und allen Rezepten)
    const uniqueLabels = new Set(allLabels || []);
    Object.values(recipes).forEach(r => {
        if (r && r.labels) {
            r.labels.forEach(l => uniqueLabels.add(l));
        }
    });
    const currentAllLabelsList = Array.from(uniqueLabels).filter(Boolean).sort();

    // Berechne zugewiesene Labels
    const assignedLabels = new Set();
    labelSections.forEach(section => {
        if (section.labels) {
            section.labels.forEach(l => assignedLabels.add(l));
        }
    });

    // Nicht zugeordnete Labels
    const unassignedLabels = currentAllLabelsList.filter(l => !assignedLabels.has(l));

    // 1. Rendere "Nicht zugeordnete Labels" Bereich
    const unassignedSectionDiv = document.createElement('div');
    unassignedSectionDiv.className = 'unassigned-labels-section';
    unassignedSectionDiv.innerHTML = `
        <h4 style="font-size: 0.8rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; margin-bottom: 2px;">Nicht zugeordnete Labels</h4>
        <div id="unassigned-labels-list" class="labels-list sortable-labels-container" style="display: flex; flex-wrap: wrap;">
        </div>
    `;
    container.appendChild(unassignedSectionDiv);

    const unassignedListEl = unassignedSectionDiv.querySelector('#unassigned-labels-list');
    if (unassignedLabels.length === 0) {
        unassignedListEl.innerHTML = `<p class="no-labels-placeholder" style="color: var(--text-muted); font-size: 0.8rem; padding: 2px 0; margin: 0; width: 100%; text-align: center;">Keine unzugeordneten Labels.</p>`;
    } else {
        unassignedLabels.forEach(label => {
            const chip = createLabelChipElement(label);
            unassignedListEl.appendChild(chip);
        });
    }

    // 2. Rendere Abschnitte
    const sectionsListDiv = document.createElement('div');
    sectionsListDiv.id = 'label-sections-list';
    sectionsListDiv.className = 'sortable-sections-container';
    container.appendChild(sectionsListDiv);

    labelSections.forEach((section, sIdx) => {
        const sectionLabels = section.labels || [];
        const isAllChecked = sectionLabels.length > 0 && sectionLabels.every(l => activeLabelFilters.has(l));
        const isIndeterminate = sectionLabels.length > 0 && !isAllChecked && sectionLabels.some(l => activeLabelFilters.has(l));

        const sectionDiv = document.createElement('div');
        sectionDiv.className = 'label-section';
        sectionDiv.dataset.id = section.id || `sec-${sIdx}`;
        sectionDiv.dataset.collapsed = section.collapsed || 'false';

        sectionDiv.innerHTML = `
            <div class="prep-section-item" style="display: flex; align-items: center; gap: 8px; width: 100%;">
                <span class="prep-drag-handle" style="display: ${labelsEditingMode ? 'flex' : 'none'}; cursor: grab; color: #cbd5e1;"><i data-feather="menu" style="width: 14px; height: 14px;"></i></span>
                <input type="checkbox" class="section-checkbox" ${isAllChecked ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;">
                <h3 class="section-title" contenteditable="${labelsEditingMode}" data-placeholder="Abschnitts-Titel..." style="margin-left: 0; padding-left: 8px; flex: 1; outline: none;">${escapeHtml(section.name)}</h3>
                <button class="section-collapse-btn" title="Zugeordnete Labels ein-/ausklappen">
                    <i data-feather="${section.collapsed ? 'chevron-right' : 'chevron-down'}" style="width: 16px; height: 16px;"></i>
                </button>
                <button class="zutat-delete-btn" title="Abschnitt entfernen" style="display: ${labelsEditingMode ? 'flex' : 'none'};"><i data-feather="x" style="width: 14px; height: 14px;"></i></button>
            </div>
            <div class="label-section-content labels-list sortable-labels-container" style="display: ${section.collapsed ? 'none' : 'flex'}; flex-wrap: wrap;">
            </div>
        `;

        const sectionContentEl = sectionDiv.querySelector('.label-section-content');
        if (sectionLabels.length === 0) {
            sectionContentEl.innerHTML = `<p class="no-labels-placeholder" style="color: var(--text-muted); font-size: 0.8rem; padding: 2px 0; margin: 0; width: 100%; text-align: center;">Zieh Labels hierher.</p>`;
        } else {
            sectionLabels.forEach(label => {
                const chip = createLabelChipElement(label);
                sectionContentEl.appendChild(chip);
            });
        }

        // Event Listeners für Sektion
        const checkbox = sectionDiv.querySelector('.section-checkbox');
        if (checkbox) {
            if (isIndeterminate) checkbox.indeterminate = true;
            checkbox.addEventListener('change', (e) => {
                const checked = e.target.checked;
                sectionLabels.forEach(l => {
                    if (checked) {
                        activeLabelFilters.add(l);
                    } else {
                        activeLabelFilters.delete(l);
                    }
                });
                renderManageLabelsModal();
                renderRecipesList();
            });
        }

        const collapseBtn = sectionDiv.querySelector('.section-collapse-btn');
        if (collapseBtn) {
            collapseBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                section.collapsed = !section.collapsed;
                saveLabelSections();
                renderManageLabelsModal();
            });
        }

        const deleteBtn = sectionDiv.querySelector('.zutat-delete-btn');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteLabelSection(sIdx);
            });
        }

        const titleEl = sectionDiv.querySelector('.section-title');
        if (titleEl) {
            titleEl.addEventListener('blur', () => {
                const newName = titleEl.textContent.trim();
                if (newName && newName !== section.name) {
                    section.name = newName;
                    saveLabelSections();
                }
            });
            titleEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    titleEl.blur();
                }
            });
        }

        sectionsListDiv.appendChild(sectionDiv);
    });

    if (typeof feather !== 'undefined') feather.replace();

    // Initialisiere SortableJS
    initializeSortables();
}

function createLabelChipElement(label) {
    const isActive = activeLabelFilters.has(label);
    const chip = document.createElement('div');
    chip.className = `label-chip ${isActive ? 'is-active' : ''}`;
    chip.style.display = 'inline-flex';
    chip.style.alignItems = 'center';
    chip.style.padding = '4px 10px';
    chip.style.borderRadius = '16px';
    chip.style.cursor = 'pointer';
    if (!isActive) {
        chip.style.background = '#f1f5f9';
        chip.style.border = '1px solid #cbd5e1';
    }
    const showTrash = labelsEditingMode ? 'inline-flex' : 'none';
    chip.innerHTML = `
        <span>${escapeHtml(label)}</span>
        <span class="remove-label" style="cursor: pointer; margin-left: 8px; display: ${showTrash}; align-items: center; color: #ef4444;" title="Label global löschen">
            <i data-feather="trash-2" style="width: 14px; height: 14px;"></i>
        </span>
    `;

    chip.addEventListener('click', (e) => {
        if (labelsEditingMode) return; // Im Edit-Modus soll Klick nichts filtern
        if (e.target.closest('.remove-label')) return; // ignore delete clicks
        if (activeLabelFilters.has(label)) {
            activeLabelFilters.delete(label);
        } else {
            activeLabelFilters.add(label);
        }
        renderManageLabelsModal();
        renderRecipesList();
    });

    chip.querySelector('.remove-label').onclick = (e) => {
        e.stopPropagation();
        deleteGlobalLabel(label);
    };

    return chip;
}

function initializeSortables() {
    if (typeof Sortable === 'undefined') return;

    // 1. Labels sortierbar machen (zwischen Nicht-zugeordnet und Sektionen)
    document.querySelectorAll('.sortable-labels-container').forEach(el => {
        const sortable = new Sortable(el, {
            group: 'labels',
            animation: 150,
            ghostClass: 'sortable-ghost',
            disabled: !labelsEditingMode,
            onEnd: () => {
                syncLabelsFromDOM();
                renderManageLabelsModal(); // Re-render to clear any placeholders
            }
        });
        labelSortables.push(sortable);
    });

    // 2. Sektionen selbst verschiebbar machen
    const sectionsListEl = document.getElementById('label-sections-list');
    if (sectionsListEl) {
        sectionsSortable = new Sortable(sectionsListEl, {
            handle: '.prep-drag-handle',
            animation: 150,
            ghostClass: 'sortable-ghost',
            disabled: !labelsEditingMode,
            onEnd: () => {
                syncLabelsFromDOM();
                renderManageLabelsModal();
            }
        });
    }
}

function syncLabelsFromDOM() {
    const sectionsList = [];
    document.querySelectorAll('.label-section').forEach((secEl, sIdx) => {
        const id = secEl.dataset.id || `sec-${sIdx}`;
        const titleEl = secEl.querySelector('.section-title');
        const name = titleEl ? titleEl.textContent.trim() : `Abschnitt ${sIdx + 1}`;
        const collapsed = secEl.dataset.collapsed === 'true';

        const sectionLabels = [];
        secEl.querySelectorAll('.label-section-content .label-chip').forEach(chip => {
            const labelText = chip.querySelector('span').textContent.trim();
            sectionLabels.push(labelText);
        });

        sectionsList.push({
            id: id,
            name: name,
            labels: sectionLabels,
            collapsed: collapsed
        });
    });

    labelSections = sectionsList;
    saveLabelSections();
}

function addLabelSection() {
    const sectionName = prompt("Name des neuen Abschnitts:");
    if (!sectionName) return;
    const cleanName = sectionName.trim();
    if (!cleanName) return;

    labelSections.push({
        id: `sec-${Date.now()}`,
        name: cleanName,
        labels: [],
        collapsed: false
    });
    saveLabelSections();
    renderManageLabelsModal();
}

function deleteLabelSection(index) {
    const section = labelSections[index];
    if (!section) return;
    const confirmDelete = confirm(`Möchtest du den Abschnitt "${section.name}" wirklich löschen? Die zugeordneten Labels werden in den unzugeordneten Bereich verschoben.`);
    if (!confirmDelete) return;

    labelSections.splice(index, 1);
    saveLabelSections();
    renderManageLabelsModal();
}

function saveLabelSections() {
    if (!isEditor) return;
    localStorage.setItem('label_sections', JSON.stringify(labelSections));
    dbFetch(`${FIREBASE_URL}/label_sections.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(labelSections)
    }).catch(err => console.warn("Konnte Label-Abschnitte nicht in Firebase sichern:", err));
}

async function deleteGlobalLabel(label) {
    if (!requireEditor()) return;
    // Rückfrage-Popup
    const confirmDelete = confirm(`Möchtest du das Label "${label}" wirklich unwiderruflich löschen? Es wird aus allen Rezepten und der globalen Liste gelöscht.`);
    if (!confirmDelete) return;

    // Remove from active filters if present
    activeLabelFilters.delete(label);

    // 1. Aus globaler Liste entfernen
    allLabels = (allLabels || []).filter(l => l !== label);
    localStorage.setItem('global_labels', JSON.stringify(allLabels));

    // Aus Sektionen entfernen
    labelSections.forEach(sec => {
        if (sec.labels) {
            sec.labels = sec.labels.filter(l => l !== label);
        }
    });
    saveLabelSections();

    // 2. Aus allen Rezepten entfernen
    let updatedCount = 0;
    const promises = [];
    Object.keys(recipes).forEach(id => {
        const recipe = recipes[id];
        if (recipe && recipe.labels && recipe.labels.includes(label)) {
            recipe.labels = recipe.labels.filter(l => l !== label);
            updatedCount++;
            
            // Firebase-Update vorbereiten
            promises.push(saveRecipeToFirebase(recipe));
        }
    });

    // 3. allLabels in Firebase sichern
    try {
        await dbFetch(`${FIREBASE_URL}/labels.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(allLabels)
        });
    } catch (e) {
        console.warn("Konnte Labels in Firebase nicht aktualisieren", e);
    }

    // Warten bis alle Rezepte aktualisiert sind
    if (promises.length > 0) {
        try {
            await Promise.all(promises);
        } catch (e) {
            console.error("Fehler beim Sichern der geänderten Rezepte", e);
        }
    }

    // 4. Cache aktualisieren und UI neu rendern
    localStorage.setItem('recipes_cache', JSON.stringify(recipes));
    showToast("Label gelöscht", `Das Label "${label}" wurde aus ${updatedCount} Rezepten gelöscht.`);
    
    // UI-Aktualisierung
    renderManageLabelsModal();
    renderRecipesList();
    if (currentRecipe) {
        currentRecipe.labels = (currentRecipe.labels || []).filter(l => l !== label);
        renderLabels(currentRecipe.labels);
    }
}

// Vorwärmen des Firebase-Suchindex, um Kaltstarts bei der ersten Suche zu verhindern
function prewarmFirebaseSearchIndex() {
    console.log("Wärme Firebase-Suchindex vor...");
    dbFetch(`${FIREBASE_URL}/.json?orderBy="product_name"&limitToFirst=1`)
        .then(res => {
            if (res.ok) console.log("Firebase-Suchindex erfolgreich vorgewärmt.");
        })
        .catch(err => console.warn("Fehler beim Vorwärmen des Firebase-Index:", err));
}

// ============================================================
// INITIALIZATION
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
    if (typeof feather !== 'undefined') feather.replace();

    initAuth();
    loadRecipesFromFirebase();

    // Automatischer Hintergrund-Sync bei Tab-Fokus und periodisch alle 60 Sekunden
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            console.log("App wieder im Vordergrund. Synchronisiere Rezepte...");
            loadRecipesFromFirebase();
        }
    });

    setInterval(() => {
        if (document.visibilityState === 'visible') {
            console.log("Periodischer Hintergrund-Sync...");
            refreshIdToken().catch(() => {});
            loadRecipesFromFirebase();
        }
    }, 60000);

    // Hub-Navigation
    document.getElementById('btn-scan')?.addEventListener('click', () => alert('Kassenzettel scannen steht erst in der Pro-Version zur Verfügung.'));
    document.getElementById('btn-new-recipe')?.addEventListener('click', createNewRecipe);

    document.getElementById('box-recipes')?.addEventListener('click', (e) => {
        if (!e.target.closest('#recipe-search') && !e.target.closest('#search-results')) showView('recipes-view');
    });

    document.getElementById('btn-back-home')?.addEventListener('click', () => {
        saveCurrentRecipeImmediately();
        showView('main-view');
    });
    document.getElementById('btn-back-from-recipe')?.addEventListener('click', () => {
        saveCurrentRecipeImmediately();
        showView(previousView);
    });

    window.addEventListener('pagehide', () => {
        saveCurrentRecipeImmediately();
    });
    window.addEventListener('beforeunload', () => {
        saveCurrentRecipeImmediately();
    });

    // Rezept-Detail Actions
    document.getElementById('btn-delete-recipe')?.addEventListener('click', () => {
        if (currentRecipe && currentRecipe.id) deleteRecipe(currentRecipe.id);
    });
    document.getElementById('btn-portion-settings')?.addEventListener('click', openPortionModal);
    document.getElementById('btn-close-portion-modal')?.addEventListener('click', closePortionModal);
    document.getElementById('btn-save-portions')?.addEventListener('click', saveManualPortions);

    document.getElementById('badge-dauer')?.addEventListener('click', openDurationModal);
    document.getElementById('btn-close-duration-modal')?.addEventListener('click', closeDurationModal);
    document.getElementById('btn-save-duration')?.addEventListener('click', saveManualDuration);

    document.getElementById('btn-close-ingredient-modal')?.addEventListener('click', closeIngredientModal);
    document.getElementById('btn-save-ingredient-detail')?.addEventListener('click', saveIngredientDetail);
    document.getElementById('btn-delete-ingredient-detail')?.addEventListener('click', () => {
        deleteIngredient(selectedIngredientIndex);
        closeIngredientModal();
    });

    // Preparation Editor Settings Toggle
    document.getElementById('btn-prep-settings')?.addEventListener('click', () => {
        const box = document.querySelector('.zubereitung-box');
        if (box) {
            const isEditing = box.classList.toggle('is-editing');
            if (sortablePrep) {
                sortablePrep.option('disabled', !isEditing);
            }
        }
    });

    // Zutaten Editor Settings Toggle (New)
    document.getElementById('btn-zutaten-settings')?.addEventListener('click', () => {
        const box = document.querySelector('.zutaten-box');
        if (box) {
            const isEditing = box.classList.toggle('is-editing');
            if (sortableIngredients) {
                sortableIngredients.option('disabled', !isEditing);
            }
        }
    });

    // Preparation Editor
    document.getElementById('btn-add-step')?.addEventListener('click', addPrepStep);
    document.getElementById('btn-add-section')?.addEventListener('click', addPrepSection);

    // Ingredient Actions (New)
    document.getElementById('btn-add-ingredient-manual')?.addEventListener('click', addIngredient);

    // Ingredient Search & Barcode
    setupInlineIngredientSearch();
    setupLabelSearch();
    document.getElementById('btn-barcode-inline')?.addEventListener('click', () => {
        document.getElementById('barcode-modal').style.display = 'flex';
        startCameraScanner();
        setupIngredientSearch(); // Suche im Scanner-Modal
    });


    document.getElementById('btn-close-barcode-modal')?.addEventListener('click', () => {
        document.getElementById('barcode-modal').style.display = 'none';
        stopCameraScanner();
    });
    document.getElementById('btn-switch-camera')?.addEventListener('click', switchCamera);

    // Stepper
    document.getElementById('btn-portion-up')?.addEventListener('click', () => updatePortions(currentPortion + 1));
    document.getElementById('btn-portion-down')?.addEventListener('click', () => updatePortions(currentPortion - 1));

    document.getElementById('btn-bring')?.addEventListener('click', openBringModal);
    document.getElementById('btn-close-bring-modal')?.addEventListener('click', closeBringModal);
    document.getElementById('btn-send-to-bring')?.addEventListener('click', sendToBring);
    document.getElementById('btn-bring-select-all')?.addEventListener('click', () => setBringAllChecked(true));
    document.getElementById('btn-bring-deselect-all')?.addEventListener('click', () => setBringAllChecked(false));

    // Escape-Taste schließt das Bring! Modal
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const bringModal = document.getElementById('bring-modal');
            if (bringModal && bringModal.style.display !== 'none') {
                closeBringModal();
            }
        }
    });

    // Rezept-Filter Event-Listener (New)
    ['filter-preis', 'filter-zeit', 'filter-kcal'].forEach(id => {
        document.getElementById(id)?.addEventListener('change', () => {
            renderRecipesList();
        });
    });

    document.getElementById('btn-reset-filters')?.addEventListener('click', () => {
        const fp = document.getElementById('filter-preis');
        const fz = document.getElementById('filter-zeit');
        const fk = document.getElementById('filter-kcal');
        if (fp) fp.value = 'alle';
        if (fz) fz.value = 'alle';
        if (fk) fk.value = 'alle';
        activeLabelFilters.clear();
        renderRecipesList();
        const modal = document.getElementById('labels-manage-modal');
        if (modal && modal.style.display !== 'none') {
            renderManageLabelsModal();
        }
    });

    // Label Manager Modal Event-Listener (New)
    document.getElementById('btn-manage-labels')?.addEventListener('click', () => {
        labelsEditingMode = false;
        const modal = document.getElementById('labels-manage-modal');
        if (modal) {
            modal.classList.remove('is-editing');
            modal.style.display = 'flex';
        }
        renderManageLabelsModal();
    });

    document.getElementById('btn-close-labels-modal')?.addEventListener('click', () => {
        document.getElementById('labels-manage-modal').style.display = 'none';
        labelsEditingMode = false;
    });

    document.getElementById('btn-close-labels-modal-action')?.addEventListener('click', () => {
        document.getElementById('labels-manage-modal').style.display = 'none';
        labelsEditingMode = false;
    });

    document.getElementById('btn-labels-settings')?.addEventListener('click', () => {
        labelsEditingMode = !labelsEditingMode;
        const modal = document.getElementById('labels-manage-modal');
        if (modal) {
            modal.classList.toggle('is-editing', labelsEditingMode);
        }
        renderManageLabelsModal();
    });

    document.getElementById('btn-add-label-section')?.addEventListener('click', addLabelSection);

    document.getElementById('btn-pdf-download')?.addEventListener('click', () => {
        window.print();
    });
});

// ============================================================
// BRING! EXPORT FEATURE
// ============================================================

/**
 * Öffnet das Bring!-Modal und befüllt es mit den aktuell
 * angezeigten Zutaten (korrekte Portionsskalierung aus dem DOM).
 */
function openBringModal() {
    if (!requireEditor()) return;
    if (!currentRecipe || !currentRecipe.zutaten || currentRecipe.zutaten.length === 0) {
        showToast('Keine Zutaten', 'Dieses Rezept hat noch keine Zutaten.', true);
        return;
    }

    const list = document.getElementById('bring-ingredient-list');
    if (!list) return;
    list.innerHTML = '';

    // Aktuelle Mengen direkt aus dem DOM lesen (korrekte Portionsskalierung)
    const domItems = document.querySelectorAll('.zutaten-list .zutat-item');

    if (domItems.length === 0) {
        // Fallback: Direkt aus currentRecipe (ohne Skalierung)
        currentRecipe.zutaten.forEach((z, i) => {
            renderBringItem(list, z.menge, z.einheit, z.name, i);
        });
    } else {
        domItems.forEach((li, i) => {
            const mengeEl = li.querySelector('.zutat-menge');
            const einheitEl = li.querySelector('.zutat-einheit-select');
            const nameEl = li.querySelector('.zutat-name');
            const menge = mengeEl ? (parseFloat(mengeEl.textContent) || '') : '';
            const einheit = einheitEl ? einheitEl.value : '';
            const name = nameEl ? nameEl.textContent.trim() : '';
            if (name) renderBringItem(list, menge, einheit, name, i);
        });
    }

    document.getElementById('bring-modal').style.display = 'flex';
}

/**
 * Rendert eine einzelne Zutatenzeile mit Custom-Checkbox im Bring!-Modal.
 */
function renderBringItem(list, menge, einheit, name, index) {
    const li = document.createElement('li');
    li.className = 'bring-item is-checked';
    li.dataset.menge = menge !== '' ? menge : '';
    li.dataset.einheit = einheit || '';
    li.dataset.name = name;

    // Lesbaren String zusammenbauen (keine doppelten Leerzeichen)
    const parts = [menge !== '' ? String(menge) : '', einheit || '', name].filter(p => p && String(p).trim() !== '');
    const displayText = parts.join(' ');

    li.innerHTML = `
        <span class="bring-checkbox">
            <svg class="bring-checkbox-check" viewBox="0 0 10 10">
                <polyline points="1.5,5 4,7.5 8.5,2.5"/>
            </svg>
        </span>
        <span class="bring-item-text">
            ${menge !== '' ? `<span class="bring-item-menge">${escapeHtml(menge)}</span>` : ''}
            ${einheit ? `<span class="bring-item-einheit">${escapeHtml(einheit)}</span>` : ''}
            ${escapeHtml(name)}
        </span>
    `;

    // Klick auf die ganze Zeile togglet Checked-Status
    li.addEventListener('click', () => {
        const isChecked = li.classList.contains('is-checked');
        li.classList.toggle('is-checked', !isChecked);
        li.classList.toggle('is-unchecked', isChecked);
    });

    list.appendChild(li);
}

/**
 * Schließt das Bring!-Modal.
 */
function closeBringModal() {
    const modal = document.getElementById('bring-modal');
    if (modal) modal.style.display = 'none';
}

/**
 * Setzt alle Checkboxen im Bring!-Modal auf checked/unchecked.
 */
function setBringAllChecked(checked) {
    const items = document.querySelectorAll('#bring-ingredient-list .bring-item');
    items.forEach(item => {
        item.classList.toggle('is-checked', checked);
        item.classList.toggle('is-unchecked', !checked);
    });
}

/**
 * Exportiert Zutaten zu Bring! über den bewährten RECIPE-Import.
 * 
 * Der type=RECIPE OneLink öffnet die App korrekt im Rezept-Import-Bereich.
 * Die Zutaten werden temporär in Firebase gespeichert (5 Min, dann auto-gelöscht),
 * damit Bring!'s App sie unter einer öffentlichen URL abrufen kann.
 */
function sendToBring() {
    const checkedItems = [...document.querySelectorAll('#bring-ingredient-list .bring-item.is-checked')];

    if (checkedItems.length === 0) {
        showToast('Keine Auswahl', 'Bitte mindestens eine Zutat auswählen.', true);
        return;
    }

    // 1. Zutaten in Bring!'s Parser-Response-Format aufbauen
    //    (Exakt das Format das api.getbring.com/rest/bringrecipes/parser zurückgibt)
    const items = checkedItems.map(item => {
        const menge = item.dataset.menge || '';
        const einheit = item.dataset.einheit || '';
        const name = item.dataset.name || '';
        const spec = [menge, einheit].filter(p => p.trim() !== '').join(' ');
        const obj = { itemId: name };
        if (spec) obj.spec = spec;
        return obj;
    });

    // 2. Rezept-Daten im Parser-Response-Format (wie Chefkoch-Parser zurückgibt)
    const recipeData = {
        name: currentRecipe?.titel || 'Rezept',
        items: items,
        yield: String(currentPortion || 1),
        baseQuantity: currentPortion || 1
    };

    // 3. Temporär in Firebase speichern (öffentliche URL für Bring!)
    const shareKey = 'bring-' + crypto.randomUUID();
    const firebaseShareUrl = `${FIREBASE_URL}/${shareKey}.json`;

    closeBringModal();
    showToast('Verbinde mit Bring!…', 'Zutaten werden übertragen…');

    dbFetch(firebaseShareUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(recipeData)
    })
    .then(res => {
        if (!res.ok) throw new Error(`Fehler ${res.status}`);

        // 4. Base64 URL-safe Encoding (exakt wie Bring!'s Widget)
        function btoaUrlSave(str) {
            return window.btoa(str).replace(/\+/g, '-').replace(/\//g, '_');
        }

        // 5. Deep Link: type=RECIPE mit direkter Firebase-URL als src
        //    Die App ruft diese URL ab und bekommt Daten im Parser-Response-Format
        const srcEncoded = btoaUrlSave(firebaseShareUrl);
        const deepLink = 'https://deeplink.getbring.com/import?type=RECIPE&src=' + srcEncoded;

        // 6. OneLink (bewiesenermaßen öffnet die App im Rezept-Import-Bereich)
        const params = new URLSearchParams();
        params.append('deep_link_value', deepLink);
        params.append('af_web_dp', deepLink);
        params.append('bring_source', 'importWidget');
        params.append('bring_medium', 'thomas-gue.github.io');
        params.append('bring_campaign', 'importRecipe');
        params.append('is_retargeting', 'false');
        params.append('utm_source', 'importWidget');
        params.append('utm_medium', 'thomas-gue.github.io');
        params.append('utm_campaign', 'importRecipe');
        params.append('pid', 'importWidget');
        params.append('c', 'thomas-gue.github.io');
        params.append('af_channel', 'importRecipe');

        const oneLinkUrl = 'https://enjoy.getbring.com/ZAzR?' + params.toString();
        window.location.href = oneLinkUrl;

        // 7. Firebase-Eintrag nach 5 Min aufräumen
        setTimeout(() => {
            dbFetch(firebaseShareUrl, { method: 'DELETE' }).catch(() => {});
        }, 5 * 60 * 1000);
    })
    .catch(err => {
        console.error('Bring! Export Fehler:', err);
        showToast('Export fehlgeschlagen', 'Prüfe deine Internetverbindung.', true);
    });
}


function createNewRecipe() {
    if (!requireEditor()) return;
    const newRecipe = {
        id: 'new-' + Date.now(),
        titel: '',
        kurzbeschreibung: '',
        kalorien: 0,
        kosten: 0.00,
        dauer: 20,
        nutriScore: null,
        portionen: 2,
        naehrwerte: null,
        zutaten: [],
        beschreibung: ''
    };
    saveRecipeToFirebase(newRecipe);
    showRecipeView(newRecipe);
}

function updatePortions(newPort) {
    currentPortion = Math.max(1, newPort);
    document.getElementById('rv-portionen').textContent = currentPortion;
    renderIngredients(currentRecipe.zutaten, currentPortion, basePortion);
    updateNutritionDisplay(currentRecipe); // Nährwerte skalieren automatisch im Display
}

// ============================================================
// FUZZY SEARCH UTILITIES FOR TYPO-TOLERANCE
// ============================================================
const COMMON_INGREDIENTS = [
    "Apfel", "Apfelmus", "Apfelsaft", "Banane", "Birne", "Erdbeeren", "Himbeeren", "Heidelbeeren", "Zitrone", "Orange",
    "Karotten", "Zwiebel", "Knoblauch", "Kartoffeln", "Tomaten", "Gurke", "Paprika", "Brokkoli", "Blumenkohl", "Spinat",
    "Zucchini", "Champignons", "Ingwer", "Erbsen", "Mais", "Salat", "Zucker", "Puderzucker", "Salz", "Pfeffer",
    "Olivenöl", "Rapsöl", "Sonnenblumenöl", "Butter", "Margarine", "Milch", "H-Milch", "Hafermilch", "Mandelmilch", "Sojamilch",
    "Sahne", "Schmand", "Saure Sahne", "Creme Fraiche", "Frischkäse", "Quark", "Magerquark", "Joghurt", "Naturjoghurt", "Griechischer Joghurt",
    "Käse", "Gouda", "Parmesan", "Mozzarella", "Feta", "Ei", "Eier", "Mehl", "Weizenmehl", "Dinkelmehl", "Vollkornmehl",
    "Haferflocken", "Zartblatt Haferflocken", "Reis", "Basmatireis", "Jasminreis", "Nudeln", "Spaghetti", "Penne", "Fusilli",
    "Tomatenmark", "Gehackte Tomaten", "Passierte Tomaten", "Gemüsebrühe", "Rinderbrühe", "Hühnerbrühe", "Senf", "Ketchup", "Mayonnaise",
    "Essig", "Balsamico", "Apfelessig", "Honig", "Ahornsirup", "Hefe", "Backpulver", "Vanillezucker", "Zimt", "Oregano",
    "Basilikum", "Petersilie", "Schnittlauch", "Thymian", "Rosmarin", "Kakaopulver", "Schokolade", "Mandeln", "Walnüsse",
    "Cashewkerne", "Erdnüsse", "Kichererbsen", "Linsen", "Rote Linsen", "Bohnen", "Kidneybohnen", "Tofu", "Hähnchenbrust",
    "Hackfleisch", "Gemischtes Hackfleisch", "Rinderhackfleisch", "Lachs", "Thunfisch", "Schinken", "Speck", "Salami"
];

// getUniqueIngredientsFromRecipes gelöscht (durch intelligenteres getFuzzyCandidates ersetzt)

function getFuzzyMatchScore(s1, s2) {
    s1 = s1.toLowerCase().trim();
    s2 = s2.toLowerCase().trim();
    if (s1 === s2) return 1.0;

    // Substring bonus
    if (s1.includes(s2) || s2.includes(s1)) {
        return 0.8 + (Math.min(s1.length, s2.length) / Math.max(s1.length, s2.length)) * 0.19;
    }

    // Levenshtein
    const track = Array(s2.length + 1).fill(null).map(() => Array(s1.length + 1).fill(null));
    for (let i = 0; i <= s1.length; i += 1) track[0][i] = i;
    for (let j = 0; j <= s2.length; j += 1) track[j][0] = j;
    for (let j = 1; j <= s2.length; j += 1) {
        for (let i = 1; i <= s1.length; i += 1) {
            const indicator = s1[i - 1] === s2[j - 1] ? 0 : 1;
            track[j][i] = Math.min(
                track[j][i - 1] + 1,
                track[j - 1][i] + 1,
                track[j - 1][i - 1] + indicator
            );
        }
    }
    const distance = track[s2.length][s1.length];
    const maxLength = Math.max(s1.length, s2.length);
    return 1.0 - (distance / maxLength);
}

function getFuzzyCandidates() {
    const candidatesMap = new Map();

    // 1. Common ingredients als Fallback / Standardkandidaten
    COMMON_INGREDIENTS.forEach(name => {
        const key = name.toLowerCase().trim();
        candidatesMap.set(key, {
            product_name: name,
            brands: "",
            barcode: "manual-" + encodeURIComponent(key),
            'energy-kcal_100g': null
        });
    });

    // Hilfsfunktion zur Bewertung der Vollständigkeit eines Zutat-Objekts
    const getParamScore = (z) => {
        let score = 0;
        const keys = ['name', 'brands', 'barcode', 'product_quantity', 'preisProKg'];
        keys.forEach(k => {
            if (z[k] !== undefined && z[k] !== null && z[k] !== '') score++;
        });
        if (z.naehrwerte) {
            const nvKeys = ['energy-kcal_100g', 'proteins_100g', 'fat_100g', 'carbohydrates_100g'];
            nvKeys.forEach(k => {
                if (z.naehrwerte[k] !== undefined && z.naehrwerte[k] !== null && z.naehrwerte[k] !== '') score++;
            });
        }
        if (z.nutriscore_score !== undefined && z.nutriscore_score !== null && z.nutriscore_score !== '') score++;
        return score;
    };

    // 2. Echte bearbeitete Zutaten aus allen Rezepten einlesen
    if (typeof recipes === 'object' && recipes !== null) {
        Object.values(recipes).forEach(r => {
            if (r && r.zutaten && Array.isArray(r.zutaten)) {
                r.zutaten.forEach(z => {
                    if (z && z.name) {
                        const key = z.name.toLowerCase().trim();
                        const score = getParamScore(z);
                        const existing = candidatesMap.get(key);
                        const existingScore = existing ? (existing._score || 0) : -1;

                        if (score > existingScore) {
                            candidatesMap.set(key, {
                                product_name: z.name,
                                brands: z.brands || '',
                                barcode: z.barcode || ("manual-" + encodeURIComponent(key)),
                                'energy-kcal_100g': z.naehrwerte ? z.naehrwerte['energy-kcal_100g'] : null,
                                proteins_100g: z.naehrwerte ? z.naehrwerte['proteins_100g'] : null,
                                fat_100g: z.naehrwerte ? z.naehrwerte['fat_100g'] : null,
                                carbohydrates_100g: z.naehrwerte ? z.naehrwerte['carbohydrates_100g'] : null,
                                'saturated-fat_100g': z.naehrwerte ? z.naehrwerte['saturated-fat_100g'] : null,
                                sugars_100g: z.naehrwerte ? z.naehrwerte['sugars_100g'] : null,
                                fiber_100g: z.naehrwerte ? z.naehrwerte['fiber_100g'] : null,
                                salt_100g: z.naehrwerte ? z.naehrwerte['salt_100g'] : null,
                                product_quantity: z.product_quantity || null,
                                preisProKg: z.preisProKg || null,
                                nutriscore_score: z.nutriscore_score !== undefined ? z.nutriscore_score : null,
                                _score: score // Interne Eigenschaft zum Vergleichen
                            });
                        }
                    }
                });
            }
        });
    }

    // Hilfs-Property _score entfernen vor Rückgabe
    return Array.from(candidatesMap.values()).map(item => {
        const clean = { ...item };
        delete clean._score;
        return clean;
    });
}

function setupInlineIngredientSearch() {
    const input = document.getElementById('inline-ingredient-search');
    const resultsEl = document.getElementById('inline-search-results');
    if (!input || !resultsEl) return;

    const doSearch = debounce(async (rawQuery) => {
        if (rawQuery.length < 2) { resultsEl.style.display = 'none'; return; }

        const cacheKey = rawQuery.toLowerCase();
        if (ingredientSearchCache[cacheKey]) {
            renderInlineResults(ingredientSearchCache[cacheKey], resultsEl);
            return;
        }

        try {
            // 1. Hole lokale Kandidaten
            const candidates = getFuzzyCandidates();

            // 2. Hole Firebase-Kandidaten per Direktsuche (erhöhtes Limit)
            const fbItems = await searchFirebaseByProductName(rawQuery, 50);

            // 3. Zusammenführen und Duplikate filtern
            const merged = [...fbItems];
            const seenBarcodes = new Set(fbItems.map(item => item.barcode));
            const seenNames = new Set(fbItems.map(item => (item.product_name || '').toLowerCase().trim()));

            candidates.forEach(cand => {
                const isManual = cand.barcode && cand.barcode.startsWith('manual-');
                if (isManual) {
                    const candName = cand.product_name.toLowerCase().trim();
                    if (!seenNames.has(candName)) {
                        merged.push(cand);
                        seenNames.add(candName);
                    }
                } else {
                    if (!seenBarcodes.has(cand.barcode)) {
                        merged.push(cand);
                        seenBarcodes.add(cand.barcode);
                    }
                }
            });

            // 4. Ähnlichkeit berechnen und sortieren
            const scored = merged.map(item => {
                const name = item.product_name || '';
                const score = getFuzzyMatchScore(name, rawQuery);
                return { item, score };
            });

            // Filter auf vernünftige Übereinstimmung (Score >= 0.35)
            const filtered = scored.filter(entry => entry.score >= 0.35);

            // Sortieren: Erst nach Match-Güte (Bucket 1=Exzellent, 2=Gut, 3=Schwach), dann nach Rank absteigend, dann nach Score absteigend
            filtered.sort((a, b) => {
                const getBucket = (score) => {
                    if (score >= 0.8) return 1;
                    if (score >= 0.5) return 2;
                    return 3;
                };
                const bucketA = getBucket(a.score);
                const bucketB = getBucket(b.score);
                if (bucketA !== bucketB) {
                    return bucketA - bucketB; // Bessere Übereinstimmung (niedrigerer Bucket) zuerst
                }
                const rankA = getIngredientRank(a.item);
                const rankB = getIngredientRank(b.item);
                if (rankB !== rankA) {
                    return rankB - rankA;
                }
                return b.score - a.score;
            });

            // Nimm die Top 8 Ergebnisse
            const finalItems = filtered.slice(0, 8).map(entry => entry.item);

            ingredientSearchCache[cacheKey] = finalItems;
            renderInlineResults(finalItems, resultsEl);
        } catch (err) {
            console.error("Fuzzy-Zutatensuche Fehler:", err);
        }
    }, 250);

    input.addEventListener('input', (e) => doSearch(e.target.value.trim()));
    document.addEventListener('click', (e) => { if (!input.contains(e.target)) resultsEl.style.display = 'none'; });
}

function renderInlineResults(items, resultsEl) {
    resultsEl.innerHTML = '';

    // Bestehende Treffer anzeigen
    items.forEach(item => {
        const div = document.createElement('div');
        div.className = 'ingredient-dropdown-item';
        const checkmark = getIngredientCheckmark(item);
        div.innerHTML = `<span class="ingredient-dropdown-name">${escapeHtml(item.product_name || '?')}</span> <span class="ingredient-dropdown-brand">${escapeHtml(item.brands)}${checkmark}</span>`;
        div.addEventListener('click', async () => {
            resultsEl.style.display = 'none';
            document.getElementById('inline-ingredient-search').value = '';
            
            let fullData = item;
            if (item.barcode && !item.barcode.startsWith('manual-') && item['fat_100g'] === undefined) {
                try {
                    const res = await dbFetch(`${FIREBASE_URL}/${item.barcode}.json`);
                    if (res.ok) {
                        const data = await res.json();
                        if (data) fullData = data;
                    }
                } catch (err) {
                    console.warn("Fehler beim Abrufen der Nährwerte:", err);
                }
            }
            
            productCache[item.barcode] = fullData;
            addIngredientFromData(item.barcode, fullData);
        });
        resultsEl.appendChild(div);
    });

    // Immer die Option "Manuell hinzufügen" am Ende anzeigen
    const manualDiv = document.createElement('div');
    manualDiv.className = 'ingredient-dropdown-item manual-add-option';
    manualDiv.style.borderTop = '1px solid #f1f5f9';
    manualDiv.style.color = 'var(--accent-blue)';
    manualDiv.style.fontWeight = '700';
    manualDiv.innerHTML = `<i data-feather="plus-circle" style="width:14px;height:14px;margin-right:6px;vertical-align:middle;"></i> hinzufügen`;
    manualDiv.addEventListener('click', () => {
        resultsEl.style.display = 'none';
        document.getElementById('inline-ingredient-search').value = '';
        addIngredient();
    });
    resultsEl.appendChild(manualDiv);

    if (typeof feather !== 'undefined') feather.replace();
    resultsEl.style.display = 'block';
}


// ============================================================
// STANDALONE PRODUKT-TEXTSUCHE (/name_index, $key-Ordering)
// Kein Firebase-Index in den Regeln nötig!
// ============================================================
function setupStandaloneSearch() {
    const input = document.getElementById('standalone-search-input');
    const resultsEl = document.getElementById('standalone-search-results');
    const spinner = document.getElementById('search-modal-spinner');
    if (!input || !resultsEl) return;

    // Event-Listener nur einmal binden (Clone-Trick)
    const fresh = input.cloneNode(true);
    input.replaceWith(fresh);

    const doSearch = debounce(async (rawQuery) => {
        if (rawQuery.length < 2) {
            resultsEl.style.display = 'none';
            return;
        }
        const cacheKey = rawQuery.toLowerCase();

        // Cache-Treffer
        if (ingredientSearchCache[cacheKey] !== undefined) {
            renderStandaloneResults(ingredientSearchCache[cacheKey], resultsEl);
            return;
        }

        spinner.style.display = 'flex';
        resultsEl.style.display = 'none';

        try {
            // Firebase Direktsuche per indiziertem product_name
            const items = await searchFirebaseByProductName(rawQuery, 15);
            // Nach Rank sortieren
            items.sort((a, b) => getIngredientRank(b) - getIngredientRank(a));
            spinner.style.display = 'none';

            ingredientSearchCache[cacheKey] = items;
            renderStandaloneResults(items, resultsEl);

        } catch (err) {
            spinner.style.display = 'none';
            console.error('Standalone search error:', err);
            resultsEl.innerHTML = '<div class="ingredient-dropdown-item ingredient-dropdown-info">Fehler bei der Suche in Firebase.</div>';
            resultsEl.style.display = 'block';
        }
    }, 280);

    fresh.addEventListener('input', (e) => doSearch(e.target.value.trim()));
}

function renderStandaloneResults(items, resultsEl) {
    resultsEl.innerHTML = '';
    if (!items || items.length === 0) {
        resultsEl.innerHTML = '<div class="ingredient-dropdown-item ingredient-dropdown-info">Keine Treffer</div>';
        resultsEl.style.display = 'block';
        return;
    }
    items.forEach(item => {
        const div = document.createElement('div');
        div.className = 'ingredient-dropdown-item';
        const checkmark = getIngredientCheckmark(item);
        const brand = item.brands ? `<span class="ingredient-dropdown-brand">${escapeHtml(item.brands)}${checkmark}</span>` : (checkmark ? `<span class="ingredient-dropdown-brand">${checkmark}</span>` : '');
        const kcal = item['energy-kcal_100g'] != null
            ? `<span class="ingredient-dropdown-kcal">${escapeHtml(item['energy-kcal_100g'])} kcal</span>` : '';
        div.innerHTML = `<span class="ingredient-dropdown-name">${escapeHtml(item.product_name || '?')}</span>${brand}${kcal}`;
        div.addEventListener('click', async () => {
            resultsEl.style.display = 'none';
            document.getElementById('search-modal').style.display = 'none';
            
            let fullData = item;
            if (item.barcode && !item.barcode.startsWith('manual-') && item['fat_100g'] === undefined) {
                try {
                    const res = await dbFetch(`${FIREBASE_URL}/${item.barcode}.json`);
                    if (res.ok) {
                        const data = await res.json();
                        if (data) fullData = data;
                    }
                } catch (err) {
                    console.warn("Fehler beim Abrufen der Nährwerte:", err);
                }
            }
            
            productCache[item.barcode] = fullData;
            addIngredientFromData(item.barcode, fullData);
        });
        resultsEl.appendChild(div);
    });
    resultsEl.style.display = 'block';
}

// ============================================================
// RECIPE DELETION
// ============================================================
async function deleteRecipe(recipeId) {
    if (!requireEditor()) return;
    if (!confirm("Bist du dir sicher, dass du das Rezept löschen willst?")) return;

    try {
        delete recipes[recipeId];
        localStorage.setItem('recipes_cache', JSON.stringify(recipes));

        // Auch aus der "Zuletzt angesehen"-Liste entfernen
        recentRecipeIds = recentRecipeIds.filter(rid => rid !== recipeId);
        localStorage.setItem('recent_recipes', JSON.stringify(recentRecipeIds));
        updateRecentList();

        const response = await dbFetch(`${FIREBASE_URL}/recipes/${recipeId}.json`, {
            method: 'DELETE'
        });

        // In Firebase unter gelöschten Rezepten registrieren (für Multi-Device Sync)
        dbFetch(`${FIREBASE_URL}/deleted_recipes/${recipeId}.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Date.now())
        }).catch(err => console.warn("Fehler beim Sichern in deleted_recipes:", err));

        if (!response.ok) throw new Error("Fehler beim Löschen");

        showToast("Gelöscht", "Rezept wurde gelöscht.", false);
        showView('recipes-view');
        renderRecipesList();
    } catch (error) {
        console.error("Lösch-Fehler:", error);
        showToast("Fehler", "Rezept konnte nicht gelöscht werden.", true);
    }
}

// ============================================================
// RECIPE LABELS
// ============================================================
function renderLabels(labels) {
    const container = document.getElementById('rv-labels-list');
    if (!container) return;
    container.innerHTML = '';

    if (!currentRecipe.labels) currentRecipe.labels = [];

    labels.forEach((label) => {
        const chip = document.createElement('div');
        chip.className = 'label-chip';
        chip.innerHTML = `
            ${escapeHtml(label)}
            <span class="remove-label" title="Label entfernen">
                <i data-feather="x"></i>
            </span>
        `;
        chip.querySelector('.remove-label').addEventListener('click', () => removeLabelFromRecipe(label));
        container.appendChild(chip);
    });
    if (typeof feather !== 'undefined') feather.replace();
}

async function addLabelToRecipe(labelName) {
    if (!requireEditor()) return;
    if (!labelName) return;
    const cleanLabel = labelName.trim();
    if (!cleanLabel) return;

    if (!currentRecipe.labels) currentRecipe.labels = [];
    if (!currentRecipe.labels.includes(cleanLabel)) {
        currentRecipe.labels.push(cleanLabel);
        renderLabels(currentRecipe.labels);
        saveCurrentRecipeImmediately();

        if (!allLabels.includes(cleanLabel)) {
            allLabels.push(cleanLabel);
            localStorage.setItem('global_labels', JSON.stringify(allLabels));
            // Save to Firebase globally
            const key = cleanLabel.replace(/[.#$[\]/]/g, '_');
            dbFetch(`${FIREBASE_URL}/labels/${encodeURIComponent(key)}.json`, {
                method: 'PUT',
                body: JSON.stringify(cleanLabel)
            }).catch(e => console.error("Fehler beim Speichern des globalen Labels", e));
        }
    }
}

function removeLabelFromRecipe(labelName) {
    if (!currentRecipe || !currentRecipe.labels) return;
    currentRecipe.labels = currentRecipe.labels.filter(l => l !== labelName);
    renderLabels(currentRecipe.labels);
    saveCurrentRecipeImmediately();
}

function setupLabelSearch() {
    const input = document.getElementById('label-search-input');
    const resultsEl = document.getElementById('label-search-results');
    if (!input || !resultsEl) return;

    input.addEventListener('input', (e) => {
        const val = e.target.value.trim().toLowerCase();
        if (val.length < 1) {
            resultsEl.style.display = 'none';
            return;
        }

        resultsEl.innerHTML = '';
        const matches = allLabels.filter(l => l.toLowerCase().includes(val));

        matches.forEach(item => {
            const div = document.createElement('div');
            div.className = 'ingredient-dropdown-item';
            div.innerHTML = `<span class="ingredient-dropdown-name">${escapeHtml(item)}</span>`;
            div.addEventListener('click', () => {
                resultsEl.style.display = 'none';
                input.value = '';
                addLabelToRecipe(item);
            });
            resultsEl.appendChild(div);
        });

        // Neu hinzufügen Option
        const exactMatch = allLabels.find(l => l.toLowerCase() === val);
        if (!exactMatch) {
            const manualDiv = document.createElement('div');
            manualDiv.className = 'ingredient-dropdown-item manual-add-option';
            manualDiv.style.borderTop = '1px solid #f1f5f9';
            manualDiv.style.color = 'var(--accent-blue)';
            manualDiv.style.fontWeight = '700';
            manualDiv.innerHTML = `<i data-feather="plus-circle" style="width:14px;height:14px;margin-right:6px;vertical-align:middle;"></i> hinzufügen`;
            manualDiv.addEventListener('click', () => {
                resultsEl.style.display = 'none';
                const newLabelValue = input.value.trim();
                input.value = '';
                addLabelToRecipe(newLabelValue);
            });
            resultsEl.appendChild(manualDiv);
        }

        if (typeof feather !== 'undefined') feather.replace();
        resultsEl.style.display = 'block';
    });

    // Hide dropdown on blur/outside click
    document.addEventListener('click', (e) => {
        if (!input.contains(e.target) && !resultsEl.contains(e.target)) {
            resultsEl.style.display = 'none';
        }
    });
}
