const DB_NAME = 'podcut_ad_signature_clips';
const STORE_NAME = 'clips';
const DB_VERSION = 1;

function openClipDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error || new Error('Failed to open IndexedDB clip cache'));
  });
}

export async function saveSignatureClipBlob(
  signatureId: string,
  blob: Blob
): Promise<void> {
  if (!signatureId || !blob || blob.size === 0) return;
  try {
    const db = await openClipDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(blob, signatureId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('Failed to write clip to IndexedDB'));
      };
    });
  } catch {
    // Non-fatal if IndexedDB is blocked in private mode
  }
}

export async function getSignatureClipBlob(
  signatureId: string
): Promise<Blob | null> {
  if (!signatureId) return null;
  try {
    const db = await openClipDb();
    return await new Promise<Blob | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(signatureId);
      req.onsuccess = () => {
        db.close();
        const val = req.result;
        resolve(val instanceof Blob && val.size > 0 ? val : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    });
  } catch {
    return null;
  }
}

export async function deleteSignatureClipBlob(
  signatureId: string
): Promise<void> {
  if (!signatureId) return;
  try {
    const db = await openClipDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(signatureId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore
  }
}

export async function clearAllSignatureClipBlobs(): Promise<void> {
  try {
    const db = await openClipDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore if IndexedDB unavailable
  }
}
