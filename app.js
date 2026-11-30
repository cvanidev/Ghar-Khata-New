// ============================================================
// GHAR-KHATA V7 — APPLICATION STATE, CLOUD SYNC AND PWA BOOTSTRAP
// UI features are maintained in the separate files under /js.
// ============================================================

const STORAGE = Object.freeze({
    CONFIG: 'gk_v7_config',
    INVENTORY: 'gk_v7_inventory',
    QUEUE: 'gk_v7_sync_queue'
});

const STATUS = Object.freeze({
    DELIVERED: 'Delivered',
    ABSENT: 'Absent'
});

const SYNC = Object.freeze({
    PENDING: 'pending',
    SYNCED: 'synced'
});

let editingEntryId = null;

const DEFAULT_SYSTEM = {
    categories: ["Groceries", "Fruits & Veggies", "Dairy", "Utilities / Gas", "Scooter Upkeep", "Society Maintenance", "Subscribed Bills"],
    items: {
        "Groceries": ["Aashirvaad Atta 10kg", "Mustard Oil", "Sugar", "Salt"],
        "Fruits & Veggies": ["Potatoes", "Onions", "Tomatoes"],
        "Dairy": ["Milk", "Paneer", "Curd"],
        "Utilities / Gas": ["Electricity Bill", "Gas Cylinder"],
        "Scooter Upkeep": ["Scooter Maintenance", "Petrol"],
        "Society Maintenance": ["Society Maintenance Charges"],
        "Subscribed Bills": ["Newspaper"]
    },
    units: ["Kg", "Litre", "Packet", "Nos"],
    watchlist: [],
    rates: {
        milkPerLitre: [{ dateFrom: "2000-01-01", val: 60 }],
        newspaperWeekday: [{ dateFrom: "2000-01-01", val: 4 }],
        newspaperWeekend: [{ dateFrom: "2000-01-01", val: 5 }]
    }
};

function readLocalJson(key, fallback) {
    try {
        const value = localStorage.getItem(key);
        return value ? JSON.parse(value) : fallback;
    } catch (error) {
        console.error(`Could not read ${key} from local storage:`, error);
        return fallback;
    }
}

function normalizeDatabase(source) {
    const input = source && typeof source === 'object' ? source : {};
    const result = {
        ...JSON.parse(JSON.stringify(DEFAULT_SYSTEM)),
        ...input,
        categories: Array.isArray(input.categories) ? input.categories : [...DEFAULT_SYSTEM.categories],
        items: { ...DEFAULT_SYSTEM.items, ...(input.items && typeof input.items === 'object' ? input.items : {}) },
        units: Array.isArray(input.units) ? input.units : [...DEFAULT_SYSTEM.units],
        watchlist: Array.isArray(input.watchlist) ? input.watchlist : [],
        rates: { ...DEFAULT_SYSTEM.rates, ...(input.rates && typeof input.rates === 'object' ? input.rates : {}) }
    };

    result.categories.forEach(category => {
        if (!Array.isArray(result.items[category])) result.items[category] = [];
    });
    Object.keys(DEFAULT_SYSTEM.rates).forEach(key => {
        if (!Array.isArray(result.rates[key]) || result.rates[key].length === 0) {
            result.rates[key] = JSON.parse(JSON.stringify(DEFAULT_SYSTEM.rates[key]));
        }
    });
    return result;
}

function normalizeLedgerItem(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const get = (...keys) => {
        for (const key of keys) {
            if (row[key] !== undefined && row[key] !== null) return row[key];
        }
        return '';
    };
    const id = get('id', 'ID');
    if (!id) return null;

    const modified = Number(get('lastModified', 'lastmodified', 'LastModified')) || 0;
    return {
        ...row,
        id: String(id),
        date: get('date', 'Date', 'timestamp'),
        name: get('name', 'Name', 'item', 'Item', 'itemName'),
        category: get('category', 'Category', 'cat'),
        qty: get('qty', 'Qty', 'quantity'),
        unit: get('unit', 'Unit'),
        amount: get('amount', 'Amount', 'total'),
        status: get('status', 'Status') || STATUS.DELIVERED,
        comment: get('comment', 'Comment'),
        contributor: get('contributor', 'Contributor') || 'Self',
        share: get('share', 'ContributionPercent') ?? 0,
        lastModified: modified,
        deleted: false
    };
}

function normalizeInventory(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.map(normalizeLedgerItem).filter(Boolean);
}

let db = normalizeDatabase(readLocalJson(STORAGE.CONFIG, DEFAULT_SYSTEM));
let inventory = normalizeInventory(readLocalJson(STORAGE.INVENTORY, []));

let apiKey = localStorage.getItem('gk_api_key');
if (!apiKey) {
    const enteredKey = prompt('Enter your Ghar-Khata Secret Token to synchronize:');
    if (enteredKey && enteredKey.trim()) {
        apiKey = enteredKey.trim();
        localStorage.setItem('gk_api_key', apiKey);
    } else {
        apiKey = '';
    }
}

const BASE_URL = 'https://script.google.com/macros/s/AKfycbzONERqJZJknMPc1E7qfNKeTTj0ZNii69yC88ydGxalbI0yFyRNVNg4EM1fwBIT7o0/exec';
const BACKEND_API_URL = `${BASE_URL}?token=${encodeURIComponent(apiKey || '')}`;

let syncQueue = readLocalJson(STORAGE.QUEUE, []);
if (!Array.isArray(syncQueue)) syncQueue = [];
let syncInProgress = false;
let pullInProgress = false;

function saveSyncQueue() {
    localStorage.setItem(STORAGE.QUEUE, JSON.stringify(syncQueue));
}

function isBackendConfigured() {
    return Boolean(apiKey && apiKey.trim()) && !BASE_URL.includes('YOUR_DEPLOYED_APPS_SCRIPT');
}

async function sendBackendRequest(payload = null, method = 'GET') {
    const options = {
        method,
        // text/plain is a CORS-safelisted content type and avoids a preflight request.
        headers: method === 'POST' ? { 'Content-Type': 'text/plain;charset=UTF-8' } : undefined,
        body: method === 'POST' ? JSON.stringify(payload) : undefined,
        mode: 'cors',
        redirect: 'follow',
        cache: 'no-store'
    };

    const response = await fetch(BACKEND_API_URL, options);
    if (!response.ok) throw new Error(`Server returned HTTP ${response.status}`);
    const data = await response.json();
    if (!data || data.error || data.status === 'error') {
        throw new Error(data?.message || data?.error || 'The server did not return a valid response.');
    }
    return data;
}

function enqueueSyncOperation(action, value) {
    const queueId = `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    if (action === 'config') {
        syncQueue = syncQueue.filter(operation => operation.action !== 'config');
        syncQueue.push({
            queueId,
            action: 'config',
            config: JSON.parse(JSON.stringify(value)),
            queuedAt: new Date().toISOString()
        });
    } else {
        const id = action === 'delete' ? String(value) : String(value?.id || '');
        if (!id) {
            console.error('Cannot queue a Ledger operation without an ID:', action, value);
            setSyncStatus('Sync Error');
            return;
        }
        // A later change to the same ID supersedes its earlier pending change.
        syncQueue = syncQueue.filter(operation => operation.id !== id);
        syncQueue.push(action === 'delete'
            ? { queueId, action: 'delete', id, queuedAt: new Date().toISOString() }
            : {
                queueId,
                action: 'upsert',
                id,
                item: JSON.parse(JSON.stringify(value)),
                queuedAt: new Date().toISOString()
            });
    }

    saveSyncQueue();
    flushSyncQueue();
}

async function flushSyncQueue() {
    if (syncInProgress || pullInProgress) return;
    if (!navigator.onLine) {
        setSyncStatus(syncQueue.length ? 'Offline - Pending' : 'Offline');
        return;
    }
    if (!isBackendConfigured()) {
        setSyncStatus('Local Only');
        return;
    }
    if (!syncQueue.length) {
        setSyncStatus('Synced');
        return;
    }

    syncInProgress = true;
    setSyncStatus('Syncing...');
    try {
        while (syncQueue.length) {
            const operation = syncQueue[0];
            let payload;
            if (operation.action === 'upsert') payload = { action: 'upsert', item: operation.item };
            else if (operation.action === 'delete') payload = { action: 'delete', id: operation.id };
            else if (operation.action === 'config') payload = { config: operation.config };
            else throw new Error(`Unknown queued operation: ${operation.action}`);

            const result = await sendBackendRequest(payload, 'POST');
            if (result.status !== 'success') throw new Error(result.message || 'Server did not confirm the write.');

            const index = syncQueue.findIndex(item => item.queueId === operation.queueId);
            if (index !== -1) {
                syncQueue.splice(index, 1);
                saveSyncQueue();
            }
        }
        setSyncStatus('Synced');
        console.info('Google Sheets confirmed all pending Ghar-Khata changes.');
    } catch (error) {
        setSyncStatus('Sync Failed');
        console.error('Cloud synchronization failed; pending changes have been retained:', error);
    } finally {
        syncInProgress = false;
    }
}

function saveConfig() {
    alphabetizeCatalogItems();
    localStorage.setItem(STORAGE.CONFIG, JSON.stringify(db));
    enqueueSyncOperation('config', db);
    if (typeof renderSettingsWorkspace === 'function') renderSettingsWorkspace();
}

function saveInventory(changedItem = null) {
    localStorage.setItem(STORAGE.INVENTORY, JSON.stringify(inventory));
    if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
    if (changedItem) enqueueSyncOperation('upsert', changedItem);
}

function deleteLedgerEntry(rowId) {
    const id = String(rowId);
    const exists = inventory.some(entry => String(entry.id) === id);
    if (!exists) return false;
    inventory = inventory.filter(entry => String(entry.id) !== id);
    localStorage.setItem(STORAGE.INVENTORY, JSON.stringify(inventory));
    if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
    enqueueSyncOperation('delete', id);
    return true;
}

function queueAllInventoryForSync() {
    enqueueSyncOperation('config', db);
    inventory.forEach(item => enqueueSyncOperation('upsert', item));
}

async function pullDatabaseFromSheet() {
    if (pullInProgress) return;
    if (!navigator.onLine) {
        setSyncStatus(syncQueue.length ? 'Offline - Pending' : 'Offline');
        if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
        return;
    }
    if (!isBackendConfigured()) {
        setSyncStatus('Local Only');
        if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
        return;
    }

    pullInProgress = true;
    setSyncStatus('Syncing...');
    try {
        const data = await sendBackendRequest(null, 'GET');
        if (!Array.isArray(data.inventory)) throw new Error('The server did not return a valid Ledger list.');

        const tombstones = new Set((Array.isArray(data.deletedIds) ? data.deletedIds : []).map(String));
        const remoteItems = normalizeInventory(data.inventory);
        const remoteMap = new Map(remoteItems.map(item => [item.id, item]));
        const localItems = normalizeInventory(inventory);
        const pendingIds = new Set(syncQueue.filter(op => op.id).map(op => String(op.id)));

        // Start from the cloud, then preserve local-only/newer records unless the
        // server has a deletion tombstone for that ID.
        for (const localItem of localItems) {
            if (tombstones.has(localItem.id)) continue;
            const remoteItem = remoteMap.get(localItem.id);
            if (!remoteItem) {
                remoteMap.set(localItem.id, localItem);
                if (!pendingIds.has(localItem.id)) enqueueSyncOperation('upsert', localItem);
            } else if (Number(localItem.lastModified || 0) > Number(remoteItem.lastModified || 0)) {
                remoteMap.set(localItem.id, localItem);
                if (!pendingIds.has(localItem.id)) enqueueSyncOperation('upsert', localItem);
            }
        }

        // Replay pending local operations on top of the merged cloud baseline.
        for (const operation of syncQueue) {
            if (operation.action === 'delete') remoteMap.delete(String(operation.id));
            if (operation.action === 'upsert' && operation.item?.id) {
                remoteMap.set(String(operation.item.id), normalizeLedgerItem(operation.item));
            }
        }

        inventory = Array.from(remoteMap.values()).filter(Boolean);
        if (data.config && !syncQueue.some(operation => operation.action === 'config')) {
            db = normalizeDatabase(data.config);
            localStorage.setItem(STORAGE.CONFIG, JSON.stringify(db));
        }
        localStorage.setItem(STORAGE.INVENTORY, JSON.stringify(inventory));

        if (typeof initDashboardDropdowns === 'function') initDashboardDropdowns();
        if (typeof renderDashboardLedger === 'function') renderDashboardLedger();

        const reportsScreen = document.getElementById('screen-reports');
        if (reportsScreen && !reportsScreen.classList.contains('hidden')) {
            const billScope = document.getElementById('vendor-bill-scope');
            if (billScope && !billScope.disabled) document.getElementById('btn-generate-bill')?.click();
            else document.getElementById('btn-generate-rep')?.click();
        }

        pullInProgress = false;
        await flushSyncQueue();
    } catch (error) {
        setSyncStatus('Sync Failed');
        console.error('Could not download/merge Google Sheets data:', error);
        if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
    } finally {
        pullInProgress = false;
    }
}

function syncForce() {
    pullDatabaseFromSheet();
}

function setSyncStatus(status) {
    const indicator = document.getElementById('sync-indicator');
    if (!indicator) return;
    indicator.innerText = status;

    if (status === 'Synced') {
        indicator.className = 'text-xxs px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/80 dark:text-emerald-400 font-bold uppercase tracking-wider';
    } else if (status === 'Syncing...') {
        indicator.className = 'text-xxs px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-950/80 dark:text-amber-400 font-bold uppercase tracking-wider animate-pulse';
    } else if (status === 'Offline' || status === 'Offline - Pending' || status === 'Local Only') {
        indicator.className = 'text-xxs px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 font-bold uppercase tracking-wider';
    } else {
        indicator.className = 'text-xxs px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 dark:bg-rose-950/80 dark:text-rose-400 font-bold uppercase tracking-wider';
    }
}

function initializeGharKhata() {
    const savedTheme = localStorage.getItem('gk_theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const activeDark = savedTheme === 'dark' || (!savedTheme && prefersDark);
    document.documentElement.classList.toggle('dark', activeDark);
    if (typeof updateThemeUIButton === 'function') updateThemeUIButton(activeDark);

    const today = typeof getLocalDateString === 'function'
        ? getLocalDateString()
        : new Date().toISOString().slice(0, 10);
    const mainDate = document.getElementById('main-date');
    const quickDate = document.getElementById('quick-log-date');
    if (mainDate && !mainDate.value) mainDate.value = today;
    if (quickDate && !quickDate.value) quickDate.value = today;

    if (typeof initDashboardDropdowns === 'function') initDashboardDropdowns();
    if (typeof renderDashboardLedger === 'function') renderDashboardLedger();
    pullDatabaseFromSheet();
}

window.addEventListener('online', pullDatabaseFromSheet);
window.addEventListener('offline', () => setSyncStatus(syncQueue.length ? 'Offline - Pending' : 'Offline'));
window.addEventListener('load', initializeGharKhata);

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js')
            .then(registration => {
                registration.update();
                console.info('Ghar-Khata service worker registered.');
            })
            .catch(error => console.error('Service worker registration failed:', error));
    });
}
